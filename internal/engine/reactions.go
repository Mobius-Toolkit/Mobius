package engine

import (
	"context"
	"log"
	"slices"
	"time"

	gh "github.com/google/go-github/v93/github"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// The reactions that show a user if Mobius acts on a comment.
const (
	gotReaction      = "eyes"
	declinedReaction = "confused"
	launchedReaction = "rocket"
)

// The replies to a comment that Mobius does not act on. Each reply gives the reason and the correct action.
const (
	noWorkstreamReply = "Mobius does not act on this comment. This issue is in no Workstream. To start the triage of it, add the label `mobius:triage`."
	closedIssueReply  = "Mobius does not act on a comment on a closed issue. To make Mobius act, reopen the issue and write the comment again."
	noTaskReply       = "Mobius does not act on this comment. This pull request has no live task. To request work, add the label `mobius:ready` to an issue."
	closedThreadReply = "Mobius does not act on this comment. Mobius acts only on an open review thread that a trusted author starts. " +
		"This thread is resolved, or an untrusted author started it. To make Mobius act, unresolve the thread and write the comment again, or write a new comment on the pull request."
)

// acknowledge adds the reaction of an agent that gets the conversation comments.
func acknowledge(ctx context.Context, repository github.Repository, comments []*gh.IssueComment) error {
	for _, comment := range comments {
		if err := acknowledgeComment(ctx, repository, false, comment.GetID()); err != nil {
			return err
		}
	}
	return nil
}

// acknowledgeComment removes the reaction of a refusal from the comment id, and adds the reaction of an agent that gets
// the comment. A comment that has the reaction of an agent that started its work keeps it, because a poll that runs again
// reads the comment again.
func acknowledgeComment(ctx context.Context, repository github.Repository, review bool, id int64) error {
	react, reacted, unreact := repository.ReactToComment, repository.ReactedToComment, repository.UnreactToComment
	if review {
		react, reacted, unreact = repository.ReactToReviewComment, repository.ReactedToReviewComment, repository.UnreactToReviewComment
	}
	if err := unreact(ctx, id, declinedReaction); err != nil {
		return err
	}
	started, err := reacted(ctx, id, launchedReaction)
	if err != nil || started {
		return err
	}
	return react(ctx, id, gotReaction)
}

// declineComments adds the reaction of a refusal to each conversation comment, and replies with reply on the issue or the pull
// request number. The store holds the comments that have a reply, so a poll that runs again writes no second reply.
func (e *Engine) declineComments(ctx context.Context, repository github.Repository, number int64, comments []*gh.IssueComment, reply string) error {
	for _, comment := range comments {
		if err := repository.ReactToComment(ctx, comment.GetID(), declinedReaction); err != nil {
			return err
		}
		if err := repository.UnreactToComment(ctx, comment.GetID(), gotReaction); err != nil {
			return err
		}
		answered, err := e.commentAnswered(ctx, repository, false, comment.GetID())
		if err != nil {
			return err
		}
		if answered {
			continue
		}
		if err := e.replyToComment(ctx, repository, number, 0, reply, false, comment.GetID()); err != nil {
			return err
		}
	}
	return nil
}

// replyToComment adds the reply to the comment as an outgoing change, and marks the comment as answered in the same
// transaction. It sends the reply at once. A reply to a review comment goes in the thread that starts with root.
func (e *Engine) replyToComment(ctx context.Context, repository github.Repository, number, root int64, reply string, review bool, comment int64) error {
	field := commentField
	if review {
		field = replyField
	}
	var id int64
	err := e.inTx(ctx, func(q *store.Queries) error {
		var err error
		if id, err = e.addOutgoingChange(ctx, q, repository.FullName, number, root, field, reply); err != nil {
			return err
		}
		return q.MarkCommentAnswered(ctx, store.MarkCommentAnsweredParams{Repository: repository.FullName, Review: review, Comment: comment})
	})
	if err != nil {
		return err
	}
	return e.sendNow(ctx, repository, id)
}

// declineReviewComment adds the reaction of a refusal to the review comment, and replies with reply in its thread. The
// store holds the comments that have a reply, so a poll that runs again writes no second reply.
func (e *Engine) declineReviewComment(ctx context.Context, repository github.Repository, number int64, comment *gh.PullRequestComment, reply string) error {
	if err := repository.ReactToReviewComment(ctx, comment.GetID(), declinedReaction); err != nil {
		return err
	}
	if err := repository.UnreactToReviewComment(ctx, comment.GetID(), gotReaction); err != nil {
		return err
	}
	answered, err := e.commentAnswered(ctx, repository, true, comment.GetID())
	if err != nil || answered {
		return err
	}
	root := comment.GetInReplyTo()
	if root == 0 {
		root = comment.GetID()
	}
	return e.replyToComment(ctx, repository, number, root, reply, true, comment.GetID())
}

func (e *Engine) commentAnswered(ctx context.Context, repository github.Repository, review bool, id int64) (bool, error) {
	return e.queries.IsCommentAnswered(ctx, store.IsCommentAnsweredParams{Repository: repository.FullName, Review: review, Comment: id})
}

// answerReviewComments declines each review comment of a trusted user that is not in an open thread, and gives the
// comments that are in an open thread. An agent gets the comments of an open thread. A comment of a thread that the
// poll does not know is not in an open thread. The caller adds the reaction of the comments that it gives, with
// acknowledgeReviewComments.
func (e *Engine) answerReviewComments(ctx context.Context, repository github.Repository, number int64, comments []*gh.PullRequestComment) ([]*gh.PullRequestComment, error) {
	threads := e.pull(repository, number).Threads
	logins := make([]string, 0)
	for _, thread := range threads {
		logins = append(logins, thread.Authors...)
		for _, c := range thread.Comments {
			logins = append(logins, c.Author)
		}
	}
	trusted, err := e.trustedAuthors(ctx, repository.AppSlug, logins)
	if err != nil {
		return nil, err
	}
	var open []*gh.PullRequestComment
	for _, comment := range comments {
		if !e.trustedUser(comment.GetUser().GetLogin()) {
			continue
		}
		isOpen := slices.ContainsFunc(e.pull(repository, number).Threads, func(thread github.ReviewThread) bool {
			return openThread(thread, trusted, appLogin(repository.AppSlug)) &&
				slices.ContainsFunc(thread.Comments, func(inThread github.ThreadComment) bool { return inThread.ID == comment.GetID() })
		})
		if !isOpen {
			if err := e.declineReviewComment(ctx, repository, number, comment, closedThreadReply); err != nil {
				return nil, err
			}
			continue
		}
		open = append(open, comment)
	}
	return open, nil
}

// acknowledgeReviewComments adds the reaction of an agent that gets the review comments.
func acknowledgeReviewComments(ctx context.Context, repository github.Repository, comments []*gh.PullRequestComment) error {
	for _, comment := range comments {
		if err := acknowledgeComment(ctx, repository, true, comment.GetID()); err != nil {
			return err
		}
	}
	return nil
}

// launched adds the reaction of an agent that starts its work on the comment id, and removes the reaction of an agent
// that gets the comment. A failed call does not stop the agent. A second call changes nothing.
func launched(ctx context.Context, repository github.Repository, review bool, id int64) {
	react, unreact := repository.ReactToComment, repository.UnreactToComment
	if review {
		react, unreact = repository.ReactToReviewComment, repository.UnreactToReviewComment
	}
	if err := react(ctx, id, launchedReaction); err != nil {
		log.Printf("react to comment %d of %s: %v", id, repository.FullName, err)
		return
	}
	if err := unreact(ctx, id, gotReaction); err != nil {
		log.Printf("remove the reaction of comment %d of %s: %v", id, repository.FullName, err)
	}
}

// launchEventComment adds the reaction of a Lead turn that starts on the event to the comment of the event. A dispatch
// event with a comment answers a question, so the reaction goes to each reply that dispatchAnswer put in the event.
func (e *Engine) launchEventComment(ctx context.Context, event *store.LeadEvent) {
	repository, err := e.repository(event.Repository)
	if err != nil {
		log.Printf("react to comment %d of %s: %v", event.Comment.Int64, event.Repository, err)
		return
	}
	if event.Kind != "dispatch" {
		launched(ctx, repository, event.Review.Bool, event.Comment.Int64)
		return
	}
	comments, err := repository.Comments(ctx, event.Issue.Int64)
	if err != nil {
		log.Printf("read the comments of issue %d of %s: %v", event.Issue.Int64, event.Repository, err)
		return
	}
	// The event comment is the newest reply of the event. A later comment is not in the event.
	var eventAt time.Time
	for _, comment := range comments {
		if comment.GetID() == event.Comment.Int64 {
			eventAt = comment.GetCreatedAt().Time
		}
	}
	var inEvent []*gh.IssueComment
	for _, comment := range comments {
		if !comment.GetCreatedAt().After(eventAt) {
			inEvent = append(inEvent, comment)
		}
	}
	replies, _, err := e.answerReplies(ctx, repository, event.Issue.Int64, inEvent)
	if err != nil {
		log.Printf("read the replies on issue %d of %s: %v", event.Issue.Int64, event.Repository, err)
		return
	}
	for _, reply := range replies {
		launched(ctx, repository, false, reply.GetID())
	}
}

// launchTriagerComments adds the reaction of a Triager run that starts to each comment of an event that the run reads.
func (e *Engine) launchTriagerComments(ctx context.Context, repository github.Repository, comments []*gh.IssueComment) error {
	for _, comment := range comments {
		isEvent, err := e.commentIsEvent(ctx, repository, comment)
		if err != nil {
			return err
		}
		if isEvent {
			launched(ctx, repository, false, comment.GetID())
		}
	}
	return nil
}
