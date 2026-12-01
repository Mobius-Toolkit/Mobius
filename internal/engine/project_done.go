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
	e.chatOrder.Lock()
	defer e.chatOrder.Unlock()
	var changed int64
	var message store.ChatMessage
	var project store.GetFinishedProjectRow
	err := e.inTx(ctx, func(q *store.Queries) error {
		var err error
		changed, err = q.SetIssueStateByRepoNumber(ctx, store.SetIssueStateByRepoNumberParams{State: state, Repository: repository, Number: number})
		if err != nil || changed == 0 || state != "closed" {
			return err
		}
		project, err = q.GetFinishedProject(ctx, store.GetFinishedProjectParams{Repository: repository, Number: number})
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		text := fmt.Sprintf("The last open sub-issue of the Project %s \"%s\" closed: %s \"%s\". Each sub-issue of the Project is closed. When the Project needs no more work, close it with close_project and its report.",
			eventRef(project.WorkstreamRepository, project.Repository, project.Number), project.Title,
			eventRef(project.WorkstreamRepository, repository, number), project.IssueTitle)
		message, _, err = e.storeLeadEvent(ctx, q, project.WorkstreamRepository, project.Workstream, project.Repository, sql.NullInt64{Int64: project.Number, Valid: true}, "project_done", text, now(), commentRef{})
		return err
	})
	if err != nil || message.ID == 0 {
		return changed, err
	}
	if err := e.announceChatMessage(ctx, leadChat(project.WorkstreamRepository, project.Workstream), eventAuthor, message); err != nil {
		return changed, err
	}
	return changed, e.sendEvents(ctx, project.WorkstreamRepository, project.Workstream)
}
