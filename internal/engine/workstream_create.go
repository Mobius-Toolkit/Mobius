package engine

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"slices"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// addWorkstreamToCreate asks the Bun server program for the Create handler: it adds the row of the new Workstream with
// no number and its outgoing create change. For an approved action, it also sets created_workstream of the action. It
// gives the id of the row and the id of its create change.
func (e *Engine) addWorkstreamToCreate(ctx context.Context, repository github.Repository, input workstreamInput, action int64, approved bool) (int64, int64, error) {
	if !approved {
		action = 0
	}
	maintenance := slices.Contains(input.Labels, maintenanceLabel)
	request := map[string]any{
		"repository":  repository.FullName,
		"title":       input.Title,
		"brief":       input.Brief,
		"evergreen":   slices.Contains(input.Labels, evergreenLabel) || maintenance,
		"maintenance": maintenance,
		"skills":      slices.Contains(input.Labels, skillsLabel),
		"action":      action,
	}
	var answer struct {
		Workstream int64 `json:"workstream"`
		Change     int64 `json:"change"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/workstreams/add-to-create", request, &answer); err != nil {
		return 0, 0, err
	}
	return answer.Workstream, answer.Change, nil
}

// sendCreate asks the Bun server program to create the issue of the Workstream row of the change and to write its
// number to the row. Then it sends the pending changes of the new number, ends the steps of the caller of the approved
// action, and marks the change sent.
func (e *Engine) sendCreate(ctx context.Context, repository github.Repository, change store.OutgoingChange) (bool, error) {
	var answer struct {
		Status string `json:"status"`
		Number int64  `json:"number"`
		Filled bool   `json:"filled"`
	}
	request := map[string]any{"repository": repository.FullName, "workstream": change.Workstream.Int64, "change": change.ID}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/workstreams/send-create", request, &answer); err != nil {
		return false, err
	}
	switch answer.Status {
	case "gone":
		return false, e.refuse(ctx, change)
	case "waiting":
		return true, nil
	case "refused":
		err := e.dropCreate(ctx, change)
		if errors.Is(err, errActionNotDone) {
			return true, nil
		}
		return false, err
	}
	if answer.Filled {
		if err := e.syncMissingWorkstreams(ctx, true); err != nil {
			return false, err
		}
	}
	if err := e.sendNewWorkstream(ctx, repository, answer.Number); err != nil {
		return false, err
	}
	if err := e.endCreate(ctx, repository, change.Workstream.Int64, answer.Number); err != nil {
		return e.failed(ctx, repository, change, err)
	}
	return false, e.markSent(ctx, change)
}

var errActionNotDone = errors.New("the action that created the Workstream is not done")

// dropCreate gives the caller of the action the refusal, and asks the Bun server program to mark the refused create
// change refused, to delete the row of the Workstream that has no issue, and to clear created_workstream of the action,
// so that a new approval of the action adds a new row and a new change. When the result of the action told that the
// number comes later, the caller first gets the refusal one time.
func (e *Engine) dropCreate(ctx context.Context, change store.OutgoingChange) error {
	if err := e.endRefusedCreate(ctx, change.Workstream.Int64); err != nil {
		return err
	}
	request := map[string]any{"workstream": change.Workstream.Int64, "change": change.ID}
	return e.bunCall(ctx, http.MethodPost, "/internal/workstreams/drop-create", request, nil)
}

// endRefusedCreate gives the caller of the action that created the Workstream row the refusal of GitHub, when the
// result of the action told that the number comes later. The Triager gets a comment, and a caller with a chat gets an
// Approval message. dropCreate clears awaits_number, so a run again gives no second message. It gives
// errActionNotDone while approve has not yet posted the result that the number comes later, so the change stays
// pending and the refusal comes after that result.
func (e *Engine) endRefusedCreate(ctx context.Context, workstream int64) error {
	e.approvedResultMu.Lock()
	defer e.approvedResultMu.Unlock()
	action, err := e.queries.GetPendingActionByCreatedWorkstream(ctx, sql.NullInt64{Int64: workstream, Valid: true})
	if errors.Is(err, sql.ErrNoRows) || err == nil && action.AwaitsNumber == 0 {
		return nil
	}
	if err != nil {
		return err
	}
	if action.State != "done" {
		return errActionNotDone
	}
	name, err := e.actionName(ctx, action)
	if err != nil {
		return err
	}
	text := fmt.Sprintf("The Owner approved %s. The result: GitHub refused the write.", name)
	c := actionCaller(action)
	if c.role != TriagerRole {
		return e.postResult(ctx, action, text, Attachments{})
	}
	triaged, err := e.repository(c.repository)
	if err != nil {
		return err
	}
	return e.commentToTriager(ctx, triaged, c.issue, text)
}

// sendNewWorkstream sends the pending outgoing changes of the new Workstream number in the order of the rows. A change
// that stays pending holds the later changes until the next poll.
func (e *Engine) sendNewWorkstream(ctx context.Context, repository github.Repository, number int64) error {
	pending, err := e.pendingChanges(ctx, repository.FullName, number)
	if err != nil {
		return err
	}
	for _, change := range pending {
		if waiting, err := e.sendLocked(ctx, repository, change); err != nil || waiting {
			return err
		}
	}
	return nil
}

// endCreate does the steps of the caller of the approved action that created the Workstream row. When the result of the
// action told that the number comes later, the caller gets a second Approval message with the number one time
// (awaits_number is the record). Then it publishes the creation for the Coordinator, and ends the triage for the
// Triager. The Triager gets no message.
func (e *Engine) endCreate(ctx context.Context, repository github.Repository, workstream, number int64) error {
	e.approvedResultMu.Lock()
	defer e.approvedResultMu.Unlock()
	action, err := e.queries.GetPendingActionByCreatedWorkstream(ctx, sql.NullInt64{Int64: workstream, Valid: true})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if action.AwaitsNumber != 0 {
		if action.State != "done" {
			return errActionNotDone
		}
		name, err := e.actionName(ctx, action)
		if err != nil {
			return err
		}
		if err := e.postResult(ctx, action, fmt.Sprintf("The Owner approved %s. The result: Created the Workstream #%d.", name, number), Attachments{}); err != nil {
			return err
		}
		if err := e.queries.ClearPendingActionAwaitsNumber(ctx, action.ID); err != nil {
			return err
		}
	}
	switch c := actionCaller(action); c.role {
	case CoordinatorRole:
		e.publish(Change{Created: &Created{repository.FullName, number}})
	case TriagerRole:
		return e.endTriage(ctx, c, repository, number, action.Time)
	}
	return nil
}
