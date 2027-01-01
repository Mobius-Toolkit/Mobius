package engine

import (
	"context"
	"net/http"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

const readyUpgradeEndpoint = "ready_upgrade"

// requestStart sets the Start of the issue number in the Bun server program. It gives false when the issue has no row
// and GitHub does not give it or gives it closed.
func (e *Engine) requestStart(ctx context.Context, repository github.Repository, number int64, by string) (bool, error) {
	var answer struct {
		Started bool `json:"started"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/issues/request-start", map[string]any{"repository": repository.FullName, "number": number, "by": by}, &answer)
	return answer.Started, err
}

// clearStart clears the Start of the issue number in the Bun server program.
func (e *Engine) clearStart(ctx context.Context, repositoryName string, number int64) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/issues/clear-start", map[string]any{"repository": repositoryName, "number": number}, nil)
}

// upgradeReadyStarts asks the Bun server program to convert the open issues with mobius:ready into incoming start
// changes, one time on the first poll of a repository or after an upgrade.
func (e *Engine) upgradeReadyStarts(ctx context.Context, repository github.Repository) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/issues/upgrade-ready-starts", map[string]any{"repository": repository.FullName}, nil)
}

// applyStartChange asks the Bun server program to apply the incoming start change. After the stored Start of a trusted
// person and the write back, it adds the Record "@actor started #N" for the chat of the issue.
func (e *Engine) applyStartChange(ctx context.Context, repository github.Repository, change store.IncomingChange) error {
	request := map[string]any{
		"repository": repository.FullName,
		"change":     map[string]any{"repository": change.Repository, "number": change.Number, "change": change.Change, "actor": change.Actor, "metadata": change.Metadata},
		"trusted":    e.trustedUser(change.Actor),
	}
	var answer struct {
		Started bool `json:"started"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/incoming/apply-start", request, &answer); err != nil || !answer.Started {
		return err
	}
	repository = e.changeRepository(change.Repository, repository)
	e.AddRecord(ctx, e.issueRecord(ctx, repository, change.Number, "@"+change.Actor+" started"))
	return nil
}

// sendStart removes the label mobius:ready from the issue as an own write, and drops it from the copied labels of the
// row.
func (e *Engine) sendStart(ctx context.Context, repository github.Repository, change store.OutgoingChange) (bool, error) {
	number := change.Number.Int64
	issue, err := repository.Issue(ctx, number)
	if err != nil {
		return e.failed(ctx, repository, change, err)
	}
	if issue == nil {
		return false, e.refuse(ctx, change)
	}
	if pending, err := e.sendLabel(ctx, repository, change, issue, readyLabel, false); pending || err != nil {
		return pending, err
	}
	if !hasLabel(issue, readyLabel) {
		return false, nil
	}
	sent, err := e.queries.GetOutgoingChange(ctx, change.ID)
	if err != nil || sent.Status != "sent" {
		return false, err
	}
	return false, e.changeCopiedLabels(ctx, change.Repository, number, nil, []string{readyLabel})
}
