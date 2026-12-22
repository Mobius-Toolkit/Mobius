package engine

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// setCopiedIssueState sets the state of the copied row of the issue number of repository, and gives the number of
// changed rows. When the row changes to closed and this closes the last open sub-issue of a Project, the same
// transaction adds the Lead event project_done, and the Lead gets it after the commit. The caller holds no
// e.chatOrder.
func (e *Engine) setCopiedIssueState(ctx context.Context, repository string, number int64, state string) (int64, error) {
	return e.setCopiedIssueStateWith(ctx, repository, number, state, true)
}

// closeTaskIssue closes the copied row of the issue of a live task with no project_done event. The end of the task
// adds that event with announceProjectDone, after its end event.
func (e *Engine) closeTaskIssue(ctx context.Context, repository string, number int64) (int64, error) {
	return e.setCopiedIssueStateWith(ctx, repository, number, "closed", false)
}

// announceProjectDone adds the Lead event project_done when the closed issue number of repository is the last open
// sub-issue of a Project. The caller holds no e.chatOrder.
func (e *Engine) announceProjectDone(ctx context.Context, repository string, number int64) error {
	e.chatOrder.Lock()
	defer e.chatOrder.Unlock()
	var message store.ChatMessage
	var project store.GetFinishedProjectRow
	err := e.inTx(ctx, func(q *store.Queries) error {
		var err error
		message, project, err = e.addProjectDone(ctx, q, repository, number)
		return err
	})
	return e.deliverProjectDone(ctx, err, message, project)
}

func (e *Engine) setCopiedIssueStateWith(ctx context.Context, repository string, number int64, state string, announce bool) (int64, error) {
	e.chatOrder.Lock()
	defer e.chatOrder.Unlock()
	var changed int64
	var message store.ChatMessage
	var project store.GetFinishedProjectRow
	err := e.inTx(ctx, func(q *store.Queries) error {
		var err error
		changed, err = q.SetIssueStateByRepoNumber(ctx, store.SetIssueStateByRepoNumberParams{State: state, Repository: repository, Number: number})
		if err != nil || changed == 0 || state != "closed" || !announce {
			return err
		}
		message, project, err = e.addProjectDone(ctx, q, repository, number)
		return err
	})
	return changed, e.deliverProjectDone(ctx, err, message, project)
}

func (e *Engine) addProjectDone(ctx context.Context, q *store.Queries, repository string, number int64) (store.ChatMessage, store.GetFinishedProjectRow, error) {
	project, err := q.GetFinishedProject(ctx, store.GetFinishedProjectParams{Repository: repository, Number: number})
	if errors.Is(err, sql.ErrNoRows) {
		return store.ChatMessage{}, project, nil
	}
	if err != nil {
		return store.ChatMessage{}, project, err
	}
	projectName, projectLink := eventName(project.WorkstreamRepository, project.Repository, project.Number, project.Title, taskLink)
	issueName, issueLink := eventName(project.WorkstreamRepository, repository, number, project.IssueTitle, taskLink)
	text := fmt.Sprintf("The last open sub-issue of the Project %s closed: %s. Each sub-issue of the Project is closed. When the Project needs no more work, close it with close_project and its report.",
		projectName, issueName)
	message, _, err := e.storeLeadEvent(ctx, q, project.WorkstreamRepository, project.Workstream, project.Repository, sql.NullInt64{Int64: project.Number, Valid: true}, "project_done", text, now(), commentRef{}, []ChatLink{projectLink, issueLink})
	return message, project, err
}

func (e *Engine) deliverProjectDone(ctx context.Context, err error, message store.ChatMessage, project store.GetFinishedProjectRow) error {
	if err != nil || message.ID == 0 {
		return err
	}
	if err := e.announceChatMessage(ctx, leadChat(project.WorkstreamRepository, project.Workstream), eventAuthor, message); err != nil {
		return err
	}
	return e.sendEvents(ctx, project.WorkstreamRepository, project.Workstream)
}
