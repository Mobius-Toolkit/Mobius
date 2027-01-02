package engine

import (
	"context"
	"net/http"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
)

// sendNow asks the Bun server program to send the outgoing change id after its caller added it, and each older pending
// change of the same item. The change stays pending when an older change stays pending or when GitHub fails. The next
// poll sends it then. Only a failed read or write of the database is an error.
func (e *Engine) sendNow(ctx context.Context, repository github.Repository, id int64) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/outgoing/send-now", map[string]any{"repository": repository.FullName, "id": id}, nil)
}

// sendOutgoingChanges asks the Bun server program to send each pending outgoing change of the repository. A failed send
// leaves the change pending, so the poll does not stop. After the send, it moves sub-issues of a Workstream that has too
// many into buckets.
func (e *Engine) sendOutgoingChanges(ctx context.Context, repository github.Repository) error {
	if err := e.bunCall(ctx, http.MethodPost, "/internal/outgoing/send", map[string]any{"repository": repository.FullName}, nil); err != nil {
		return err
	}
	e.fillBuckets(ctx, repository)
	return nil
}

// sendPendingChanges asks the Bun server program to send the pending outgoing changes of the issue or pull request
// number in the order of the rows. A change that stays pending holds the later changes until the next poll.
func (e *Engine) sendPendingChanges(ctx context.Context, repository github.Repository, number int64) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/outgoing/send-pending", map[string]any{"repository": repository.FullName, "number": number}, nil)
}

// sendIssueCreateNow asks the Bun server program to send the outgoing create change of issueID while it holds the lock of
// the item. When the row keeps no number and still exists, the Bun server program sets awaits_number in the same lock.
func (e *Engine) sendIssueCreateNow(ctx context.Context, repository github.Repository, issueID, createID int64) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/outgoing/send-issue-create", map[string]any{"repository": repository.FullName, "issue": issueID, "change": createID}, nil)
}

func (e *Engine) postCommentRequest(ctx context.Context, repository github.Repository, number int64, text string, once bool) error {
	request := map[string]any{"repository": repository.FullName, "number": number, "text": text, "once": once}
	return e.bunCall(ctx, http.MethodPost, "/internal/outgoing/post-comment", request, nil)
}

// postComment asks the Bun server program to add a comment on the issue or the pull request number as an outgoing
// change, and to send it at once.
func (e *Engine) postComment(ctx context.Context, repository github.Repository, number int64, text string) error {
	return e.postCommentRequest(ctx, repository, number, text, false)
}

// postCommentOnce is postComment, but the Bun server program adds no row when the newest comment change of the item is
// pending or sent and has the same text. A step that runs again after a failure thus makes no second comment.
func (e *Engine) postCommentOnce(ctx context.Context, repository github.Repository, number int64, text string) error {
	return e.postCommentRequest(ctx, repository, number, text, true)
}

// linkSentApproval asks the Bun server program to give the newest ready_for_review Inbox item of the task the URL of the
// approval comment of the task, when the comment is on GitHub.
func (e *Engine) linkSentApproval(ctx context.Context, taskID int64) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/outgoing/link-sent-approval", map[string]any{"task": taskID}, nil)
}

// SendField sends the outgoing change id with a field that Go writes, for the Bun server program. It tells if the change
// stays pending, and if it is the create change of an issue that is sent, so the Bun server program sends the later
// changes of the issue under the same lock.
func (e *Engine) SendField(ctx context.Context, repositoryName string, id int64) (stays, remaining bool, err error) {
	repository, err := e.repository(repositoryName)
	if err != nil {
		return false, false, err
	}
	change, err := e.queries.GetOutgoingChange(ctx, id)
	if err != nil {
		return false, false, err
	}
	if stays, err = e.sendField(ctx, repository, change); stays || err != nil {
		return stays, false, err
	}
	if !change.Issue.Valid || change.Field != createField {
		return false, false, nil
	}
	sent, err := e.queries.GetOutgoingChange(ctx, id)
	return false, err == nil && sent.Status == "sent", err
}
