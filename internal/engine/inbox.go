package engine

import (
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/Mobius-Toolkit/Mobius/internal/store"
	gh "github.com/google/go-github/v93/github"
)

// The kinds of the Inbox items.
const (
	questionKind       = "question"
	stoppedKind        = "stopped"
	lostKind           = "lost"
	readyForReviewKind = "ready for review"
	fullDiskKind       = "full disk"
	accessCheckKind    = "access check"
	approvalKind       = "approval"
	todoKind           = "todo"
	toolUpgradeKind    = "tool upgrade"
)

var inboxKinds = []string{questionKind, stoppedKind, lostKind, readyForReviewKind, leadFailedKind}

// Queries gives the queries of the store to the go.sock routes that format an Inbox item for the Bun server program.
func (e *Engine) Queries() *store.Queries {
	return e.queries
}

// Inbox gives the Inbox items that the Owner did not dismiss, the oldest first.
func (e *Engine) Inbox(ctx context.Context) ([]store.InboxItem, error) {
	return e.queries.ListOpenInboxItems(ctx)
}

// The outcomes of SendAgainCopy.
const (
	sendAgainSent   = "sent"
	sendAgainClosed = "closed"
	sendAgainSealed = "sealed"
)

// SendAgainCopy cancels the waiting chat message id. Then it adds a copy of the message at the end of the chat, with
// its text, images and Inbox items, and the agent gets the copy at once. The copy has a browser id, so a restart of
// Mobius gives it again. It gives sendAgainSealed while Mobius restarts for an upgrade, and sendAgainClosed for a
// message that is already delivered or cancelled, which gets no copy.
func (e *Engine) SendAgainCopy(ctx context.Context, id int64) (string, error) {
	if e.sealed() {
		return sendAgainSealed, nil
	}
	message, err := e.queries.GetChatMessage(ctx, id)
	if err != nil {
		return "", err
	}
	if message.DeliveredAt.Valid {
		return sendAgainClosed, nil
	}
	images, err := e.messageImages(message.ID)
	if err != nil {
		return "", err
	}
	inboxItems, err := inboxItemsOf(message)
	if err != nil {
		return "", err
	}
	selections, err := selectionsOf(message)
	if err != nil {
		return "", err
	}
	cancelled, err := e.queries.CancelChatMessage(ctx, store.CancelChatMessageParams{CancelledAt: sql.NullString{String: now(), Valid: true}, ID: message.ID})
	if errors.Is(err, sql.ErrNoRows) {
		return sendAgainClosed, nil
	}
	if err != nil {
		return "", err
	}
	if cancelled.Author != approvalAuthor {
		e.publish(Change{Message: &cancelled})
	}
	key := ChatKey{Organization: message.Organization, Repository: message.Repository, Workstream: message.Workstream}
	if err := e.storeChat(ctx, key, ownerAuthor, rand.Text(), message.Text, images, inboxItems, selections, message.Voice != 0, message.VoiceSeconds); err != nil {
		restored, undoErr := e.queries.UndoCancelChatMessage(context.WithoutCancel(ctx), message.ID)
		if undoErr == nil && restored.Author != approvalAuthor {
			e.publish(Change{Message: &restored})
		}
		return "", errors.Join(err, undoErr)
	}
	e.forgetChatMessage(key, message.ID)
	return sendAgainSent, nil
}

// ErrNoInboxItem is the error of an Inbox item that does not exist.
var ErrNoInboxItem = errors.New("the Inbox has no such item")

// WithAnswerLock calls the route answer-locked of the Bun server program for token while it holds ownerAnswerMu,
// which the poll read of the new comments shares.
func (e *Engine) WithAnswerLock(ctx context.Context, token string) error {
	e.ownerAnswerMu.Lock()
	defer e.ownerAnswerMu.Unlock()
	return e.inboxCall(ctx, "answer-locked", map[string]any{"token": token}, nil)
}

// OwnerComment posts body as a comment on the issue of repository with the user token of the Owner. It returns a
// refusal when the Mobius App has no access to the repository, and when the Owner did not authorize the Mobius App.
func (e *Engine) OwnerComment(ctx context.Context, repository string, issue int64, body string) (*gh.IssueComment, error) {
	found, err := e.repository(repository)
	if err != nil {
		return nil, err
	}
	asOwner, err := e.github.AsOwner(ctx, found)
	if err != nil {
		// The text tells the Owner how to authorize the Mobius App.
		return nil, refusal(err.Error())
	}
	comment, err := asOwner.AddComment(context.WithoutCancel(ctx), issue, body)
	if err != nil {
		return nil, err
	}
	e.ownerCommentsMu.Lock()
	e.ownerComment = comment
	e.ownerCommentsMu.Unlock()
	return comment, nil
}

// AnswerCommentEvents does for the comment of the Owner that OwnerComment posted what the poll does when it reads the
// comment: the Lead gets its event, and a task in asked continues.
func (e *Engine) AnswerCommentEvents(ctx context.Context, repository string, issue, comment int64) error {
	e.ownerCommentsMu.Lock()
	posted := e.ownerComment
	e.ownerComment = nil
	e.ownerCommentsMu.Unlock()
	if posted.GetID() != comment {
		return fmt.Errorf("the comment %d of %s#%d is not known", comment, repository, issue)
	}
	found, err := e.repository(repository)
	if err != nil {
		return err
	}
	issueRead, err := found.Issue(ctx, issue)
	if err != nil {
		return err
	}
	if issueRead == nil {
		return nil
	}
	return e.commentEvents(ctx, found, issueRead, []*gh.IssueComment{posted})
}

// CloseQuestionItems dismisses the open question items of the issue.
func (e *Engine) CloseQuestionItems(ctx context.Context, repository string, issue int64) error {
	return e.closeQuestionItems(ctx, repository, issue)
}

// ApproveMerge approves the commit of the pull request of the open ready for review Inbox item id with the user token
// of the Owner, and marks the item as merging. The mark is one transaction that compares the items with the read before
// the approval, so a concurrent merge or refusal of the item gives a refusal. It returns a refusal when the item is not open, when the task of its issue is not in ready_for_review with the pull
// request of the item, when a todo of the task blocks (blockedByTodos), and when the Owner did not authorize the
// Mobius App.
func (e *Engine) ApproveMerge(ctx context.Context, id int64, commit string) error {
	item, err := e.queries.GetInboxItem(ctx, id)
	if err != nil {
		return err
	}
	if item.DismissedAt.Valid || item.Kind != readyForReviewKind || item.Merging != 0 {
		return refuse("This item is not waiting for a merge.")
	}
	task, err := e.queries.GetLiveTask(ctx, store.GetLiveTaskParams{Repository: item.Repository, Issue: item.Issue})
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if err != nil || task.State != "ready_for_review" || task.PullRequest.Int64 != item.PullRequest {
		return refuse("The task of #%d is not ready for review.", item.Issue)
	}
	blocked, err := e.blockedByTodos(ctx, task)
	if err != nil {
		return err
	}
	if blocked {
		return refuse("Pull request #%d has open todos. Close them first.", item.PullRequest)
	}
	repository, err := e.repository(item.Repository)
	if err != nil {
		return err
	}
	asOwner, err := e.github.AsOwner(ctx, repository)
	if err != nil {
		// The text tells the Owner how to authorize the Mobius App.
		return refusal(err.Error())
	}
	if _, err := asOwner.Approve(context.WithoutCancel(ctx), item.PullRequest, commit); err != nil {
		return err
	}
	started, err := e.startMergeItems(context.WithoutCancel(ctx), task, item.MergeRefusal)
	if err != nil {
		return err
	}
	if !started {
		return refuse("This item is not waiting for a merge.")
	}
	return nil
}

func inboxChat(item store.InboxItem) ChatKey {
	return ChatKey{item.Organization, item.WorkstreamRepository, item.Workstream}
}

// chatInboxItem gives the card of item for a chat message, matching itemReference in the web UI.
func chatInboxItem(item store.InboxItem) ChatInboxItem {
	ofPullRequest := item.Kind == readyForReviewKind ||
		item.Kind == todoKind ||
		(item.Kind == ownerActionKind && item.PullRequest != 0)
	var reference, link string
	if item.Issue != 0 {
		if ofPullRequest {
			reference = fmt.Sprintf("PR #%d", item.PullRequest)
		} else {
			reference = fmt.Sprintf("#%d", item.Issue)
		}
	}
	if ofPullRequest {
		// The web URL of a pull request differs from the web URL of its issue only in the path.
		link = strings.TrimSuffix(item.Link, fmt.Sprintf("/issues/%d", item.Issue)) + fmt.Sprintf("/pull/%d", item.PullRequest)
	} else {
		link = item.Link
	}
	return ChatInboxItem{Reference: reference, Title: item.Title, Reason: item.Reason, Link: link}
}

// cardFirst gives the card of item before the Inbox items of a message.
func cardFirst(item store.InboxItem, inboxItems []ChatInboxItem) []ChatInboxItem {
	return append([]ChatInboxItem{chatInboxItem(item)}, inboxItems...)
}

// PostOwnerMessage adds text with the images, the Inbox items and the selections of attachments as a message of the
// Owner with the card of the Inbox item id to its chat. The agent of the chat gets it.
func (e *Engine) PostOwnerMessage(ctx context.Context, id int64, text string, attachments Attachments) error {
	item, err := e.queries.GetInboxItem(ctx, id)
	if err != nil {
		return err
	}
	return e.postChat(ctx, inboxChat(item), ownerAuthor, rand.Text(), text, attachments.Images, cardFirst(item, attachments.InboxItems), attachments.Selections, attachments.Voice, attachments.VoiceSeconds)
}

// AddDisplayOnlyOwnerMessage adds text with the Inbox items, the selections and the voice of attachments as a
// display-only message of the Owner with the card of the Inbox item id to its chat.
func (e *Engine) AddDisplayOnlyOwnerMessage(ctx context.Context, id int64, text string, attachments Attachments) error {
	item, err := e.queries.GetInboxItem(ctx, id)
	if err != nil {
		return err
	}
	err = e.addDisplayOnlyChatMessage(ctx, inboxChat(item), text, cardFirst(item, attachments.InboxItems), attachments.Selections, attachments.Voice, attachments.VoiceSeconds)
	return err
}

const failedMessageStartLength = 40

func failedMessageStart(text string) string {
	start, _, _ := strings.Cut(strings.TrimSpace(text), "\n")
	start = strings.TrimSpace(start)
	if utf8.RuneCountInString(start) <= failedMessageStartLength {
		return start
	}
	return string([]rune(start)[:failedMessageStartLength]) + "…"
}
