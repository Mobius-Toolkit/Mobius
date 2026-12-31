package engine

import (
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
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

// addInboxItem adds the Inbox item at the time now, and sends it to the listeners.
func (e *Engine) addInboxItem(ctx context.Context, params store.AddInboxItemParams) error {
	params.Time = now()
	item, err := e.queries.AddInboxItem(ctx, params)
	if err != nil {
		return err
	}
	e.publish(Change{Inbox: &item})
	return nil
}

// addQuestion adds a chat message with the text of the question item to the chat of the item, then the item with a link
// to the message, and sends both to the listeners.
func (e *Engine) addQuestion(ctx context.Context, params store.AddInboxItemParams) (store.InboxItem, error) {
	item, message, err := e.storeQuestion(ctx, e.queries, params)
	if err != nil {
		return item, err
	}
	return item, e.announceQuestion(ctx, item, message)
}

// storeQuestion writes the chat message and the item of addQuestion with q, and sends them to no listener.
func (e *Engine) storeQuestion(ctx context.Context, q *store.Queries, params store.AddInboxItemParams) (store.InboxItem, store.ChatMessage, error) {
	key := ChatKey{params.Organization, params.WorkstreamRepository, params.Workstream}
	message, err := e.storeChatMessage(ctx, q, key, questionAuthor, params.Text, "", "", nil, nil, false, 0)
	if err != nil {
		return store.InboxItem{}, message, err
	}
	params.ChatMessage = sql.NullInt64{Int64: message.ID, Valid: true}
	params.Time = now()
	item, err := q.AddInboxItem(ctx, params)
	return item, message, err
}

func (e *Engine) announceQuestion(ctx context.Context, item store.InboxItem, message store.ChatMessage) error {
	e.publish(Change{Inbox: &item})
	e.publish(Change{Message: &message})
	return e.publishUnread(ctx, ChatKey{item.Organization, item.WorkstreamRepository, item.Workstream})
}

func isCoordinatorQuestion(item store.InboxItem) bool {
	return item.Kind == questionKind && item.Repository == "" && item.Issue == 0
}

// Inbox gives the Inbox items that the Owner did not dismiss, the oldest first.
func (e *Engine) Inbox(ctx context.Context) ([]store.InboxItem, error) {
	return e.queries.ListOpenInboxItems(ctx)
}

// closeInboxItems dismisses each Inbox item of repository whose action of the Owner is done. It reads the issue of the
// item from GitHub.
//   - A stopped task is done when its task is no longer in needs_human. A Judge that runs from needs_human keeps it open.
//   - A lost task is done when the issue has a live task.
//   - Each of these items and each question is done when its issue is closed.
//
// A ready for review item is not done when its issue is closed: it stays until its task leaves ready_for_review. A
// question is also done when a trusted user removes mobius:question (applyStateLabelsChange).
func (e *Engine) closeInboxItems(ctx context.Context, repository github.Repository) error {
	items, err := e.Inbox(ctx)
	if err != nil {
		return err
	}
	for _, item := range items {
		if item.Repository != repository.FullName || !slices.Contains([]string{questionKind, stoppedKind, lostKind}, item.Kind) {
			continue
		}
		issue, err := repository.Issue(ctx, item.Issue)
		if err != nil {
			return err
		}
		done, err := e.actionDone(ctx, issue, item)
		if err != nil {
			return err
		}
		if !done {
			continue
		}
		if err := e.Dismiss(ctx, item.ID); err != nil {
			return err
		}
	}
	return nil
}

// actionDone tells if the action of the Owner of the item is done.
func (e *Engine) actionDone(ctx context.Context, issue *gh.Issue, item store.InboxItem) (bool, error) {
	if issue == nil || issue.GetState() == "closed" {
		return true, nil
	}
	switch item.Kind {
	case stoppedKind:
		task, err := e.queries.GetLiveTask(ctx, store.GetLiveTaskParams{Repository: item.Repository, Issue: item.Issue})
		if errors.Is(err, sql.ErrNoRows) {
			return true, nil
		}
		return err == nil && task.State != "needs_human" && !judgesHuman(task), err
	case lostKind:
		_, err := e.queries.GetLiveTask(ctx, store.GetLiveTaskParams{Repository: item.Repository, Issue: item.Issue})
		if errors.Is(err, sql.ErrNoRows) {
			return false, nil
		}
		return err == nil, err
	}
	return false, nil
}

// reopenStoppedItem opens the newest stopped item of the issue of the question item again, when the live task of the
// issue is in needs_human and a question item of the issue was open when the stopped item closed.
func (e *Engine) reopenStoppedItem(ctx context.Context, question store.InboxItem) error {
	task, err := e.queries.GetLiveTask(ctx, store.GetLiveTaskParams{Repository: question.Repository, Issue: question.Issue})
	if errors.Is(err, sql.ErrNoRows) || err == nil && task.State != "needs_human" {
		return nil
	}
	if err != nil {
		return err
	}
	stopped, err := e.queries.GetNewestInboxItem(ctx, store.GetNewestInboxItemParams{Repository: question.Repository, Issue: question.Issue, Kind: stoppedKind})
	if errors.Is(err, sql.ErrNoRows) || err == nil && !stopped.DismissedAt.Valid {
		return nil
	}
	if err != nil {
		return err
	}
	dismissed, err := time.Parse(time.RFC3339Nano, stopped.DismissedAt.String)
	if err != nil {
		return err
	}
	questions, err := e.queries.ListIssueInboxItems(ctx, store.ListIssueInboxItemsParams{Repository: question.Repository, Issue: question.Issue, Kind: questionKind})
	if err != nil {
		return err
	}
	replaced := false
	for _, item := range questions {
		asked, err := time.Parse(time.RFC3339Nano, item.Time)
		if err != nil {
			return err
		}
		closed := time.Time{}
		if item.DismissedAt.Valid {
			if closed, err = time.Parse(time.RFC3339Nano, item.DismissedAt.String); err != nil {
				return err
			}
		}
		if !asked.After(dismissed) && (!item.DismissedAt.Valid || !closed.Before(dismissed)) {
			replaced = true
			break
		}
	}
	if !replaced {
		return nil
	}
	item, err := e.queries.ReopenInboxItem(ctx, stopped.ID)
	if err != nil {
		return err
	}
	e.publish(Change{Inbox: &item})
	return nil
}

// openIssueItems gives each open Inbox item of the kinds on the issue number of repository.
func (e *Engine) openIssueItems(ctx context.Context, repository string, number int64, kinds ...string) ([]store.InboxItem, error) {
	items, err := e.Inbox(ctx)
	if err != nil {
		return nil, err
	}
	return slices.DeleteFunc(items, func(item store.InboxItem) bool {
		return item.Repository != repository || item.Issue != number || !slices.Contains(kinds, item.Kind)
	}), nil
}

// hasOpenQuestion tells if the issue number of repository has an open question Inbox item.
func (e *Engine) hasOpenQuestion(ctx context.Context, repository string, number int64) (bool, error) {
	items, err := e.openIssueItems(ctx, repository, number, questionKind)
	return len(items) > 0, err
}

// dismissIssueItems dismisses each Inbox item of the kinds that is open on the issue number of repository.
func (e *Engine) dismissIssueItems(ctx context.Context, repository string, number int64, kinds ...string) error {
	items, err := e.openIssueItems(ctx, repository, number, kinds...)
	if err != nil {
		return err
	}
	return e.dismissItems(ctx, items)
}

// dismissItems dismisses each item of items.
func (e *Engine) dismissItems(ctx context.Context, items []store.InboxItem) error {
	for _, item := range items {
		if err := e.Dismiss(ctx, item.ID); err != nil {
			return err
		}
	}
	return nil
}

// SendAgain cancels the waiting message of the open Lead failed item id and closes the item. Then it adds a copy of
// the message at the end of the chat, with its text, images and Inbox items, and the agent gets the copy at once. The
// copy has a browser id, so a restart of Mobius gives it again. A message that is already delivered only closes the
// item and gets no copy. Its Record is for the chat of the item.
func (e *Engine) SendAgain(ctx context.Context, id int64) (Record, error) {
	item, err := e.queries.GetInboxItem(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return Record{}, refuse("This item has no message to send again.")
	}
	if err != nil {
		return Record{}, err
	}
	if item.Kind != leadFailedKind || item.DismissedAt.Valid || !item.ChatMessage.Valid {
		return Record{}, refuse("This item has no message to send again.")
	}
	if e.sealed() {
		return Record{}, refuse("Mobius restarts for an upgrade. Send the message after the restart.")
	}
	message, err := e.queries.GetChatMessage(ctx, item.ChatMessage.Int64)
	if err != nil {
		return Record{}, err
	}
	if message.DeliveredAt.Valid {
		return e.dismissWithRecord(ctx, item)
	}
	images, err := e.messageImages(message.ID)
	if err != nil {
		return Record{}, err
	}
	inboxItems, err := inboxItemsOf(message)
	if err != nil {
		return Record{}, err
	}
	selections, err := selectionsOf(message)
	if err != nil {
		return Record{}, err
	}
	cancelled, err := e.queries.CancelChatMessage(ctx, store.CancelChatMessageParams{CancelledAt: sql.NullString{String: now(), Valid: true}, ID: message.ID})
	if errors.Is(err, sql.ErrNoRows) {
		return e.dismissWithRecord(ctx, item)
	}
	if err != nil {
		return Record{}, err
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
		return Record{}, errors.Join(err, undoErr)
	}
	e.forgetChatMessage(key, message.ID)
	if err := e.Dismiss(ctx, id); err != nil {
		return Record{}, err
	}
	return recordIn(sendAgainRecord(item), inboxChat(item)), nil
}

// dismissWithRecord dismisses item and gives the Record of the dismissal for its chat.
func (e *Engine) dismissWithRecord(ctx context.Context, item store.InboxItem) (Record, error) {
	if err := e.Dismiss(ctx, item.ID); err != nil {
		return Record{}, err
	}
	return e.dismissRecord(ctx, item), nil
}

// ErrNoInboxItem is the error of an Inbox item that does not exist.
var ErrNoInboxItem = errors.New("the Inbox has no such item")

// ErrNoInboxIssue is the error of an Inbox item with no issue.
var ErrNoInboxIssue = errors.New("the Inbox item has no issue")

// AnswerInboxItem posts text as a comment on the issue of the Inbox item id, with the user token of the Owner, and
// gives the GitHub URL of the comment. The comment has the Inbox items and the selections of attachments as Markdown
// before the text. GitHub has no image in a comment, so images go in a message of the Owner to the chat of the item,
// with the URL of the comment. For a question of the Coordinator, it adds text with all attachments to the Coordinator
// chat as a message of the Owner, dismisses the item, and gives an empty URL. It stores the id of the comment in
// $.github.answers of the item, so the poll treats the comment as a comment of a trusted user. For a question of an
// issue, it also acts on the comment at once (actOnAnswer). It returns a refusal when the Owner did not authorize the
// Mobius App, and when the question item is closed. Its Record is for the chat of the item.
func (e *Engine) AnswerInboxItem(ctx context.Context, id int64, text string, attachments Attachments) (string, Record, error) {
	item, err := e.queries.GetInboxItem(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return "", Record{}, ErrNoInboxItem
	}
	if err != nil {
		return "", Record{}, err
	}
	if isCoordinatorQuestion(item) {
		if item.DismissedAt.Valid {
			return "", Record{}, refuse("The Coordinator withdrew this question, or the Owner answered it.")
		}
		key := ChatKey{Organization: item.Organization}
		if err := e.SendChat(ctx, key, rand.Text(), text, attachments.Images, cardFirst(item, attachments.InboxItems), attachments.Selections, attachments.Voice, attachments.VoiceSeconds); err != nil {
			return "", Record{}, err
		}
		if err := e.queries.SetInboxItemAnswer(ctx, store.SetInboxItemAnswerParams{Answer: text, ID: id}); err != nil {
			return "", Record{}, err
		}
		if err := e.Dismiss(ctx, id); err != nil {
			return "", Record{}, err
		}
		return "", e.itemRecord(ctx, "answered", item), nil
	}
	if item.Issue == 0 {
		return "", Record{}, ErrNoInboxIssue
	}
	e.ownerAnswerMu.Lock()
	defer e.ownerAnswerMu.Unlock()
	if item, err = e.queries.GetInboxItem(ctx, id); err != nil {
		return "", Record{}, err
	}
	if item.Kind == questionKind && item.DismissedAt.Valid {
		return "", Record{}, refuse("This question is already answered or closed.")
	}
	repository, err := e.repository(item.Repository)
	if err != nil {
		return "", Record{}, err
	}
	asOwner, err := e.github.AsOwner(ctx, repository)
	if err != nil {
		// The text tells the Owner how to authorize the Mobius App.
		return "", Record{}, refusal(err.Error())
	}
	ctx = context.WithoutCancel(ctx)
	body := text
	if markdown := attachmentsMarkdown(attachments); markdown != "" {
		body = markdown
		if !empty(text) {
			body += "\n\n" + text
		}
	}
	if empty(body) {
		chat := "Lead chat"
		if item.Workstream == 0 {
			chat = "Coordinator chat"
		}
		body = "The images of my answer are in the " + chat + "."
	}
	comment, err := asOwner.AddComment(ctx, item.Issue, body)
	if err != nil {
		return "", Record{}, err
	}
	if err := e.queries.SetAnswerComment(ctx, store.SetAnswerCommentParams{Comment: comment.GetID(), ID: id}); err != nil {
		return "", Record{}, err
	}
	e.addInboxOwnerMessage(ctx, item, text, attachments)
	if len(attachments.Images) > 0 {
		note := fmt.Sprintf("Images of my answer on %s: %s", chatInboxItem(item).Reference, comment.GetHTMLURL())
		e.postInboxOwnerMessage(ctx, item, note, Attachments{Images: attachments.Images})
	}
	if item.Kind == questionKind {
		if err := e.actOnAnswer(ctx, repository, item, comment); err != nil {
			return "", Record{}, err
		}
	}
	return comment.GetHTMLURL(), e.itemRecord(ctx, "answered", item), nil
}

// actOnAnswer does for the answer comment of a question item what the poll does when it reads the comment: the Lead
// gets its event, a task in asked continues, and the question items of the issue close. The poll skips the comment only
// after all of this succeeds (MarkAnswerHandled), so a failed step leaves the comment to the poll. The caller holds
// ownerAnswerMu.
func (e *Engine) actOnAnswer(ctx context.Context, repository github.Repository, item store.InboxItem, comment *gh.IssueComment) error {
	issue, err := repository.Issue(ctx, item.Issue)
	if err != nil {
		return err
	}
	if issue != nil {
		if err := e.commentEvents(ctx, repository, issue, []*gh.IssueComment{comment}); err != nil {
			return err
		}
	}
	if err := e.closeQuestionItems(ctx, item.Repository, item.Issue); err != nil {
		return err
	}
	return e.queries.MarkAnswerHandled(ctx, store.MarkAnswerHandledParams{Comment: comment.GetID(), ID: item.ID})
}

// mergingPullRequests gives the numbers of the pull requests of the ready for review Inbox items of repository in the
// merging state. A dismissed item counts: the Owner started the merge, and the poll must read the approval to do it.
func (e *Engine) mergingPullRequests(ctx context.Context, repository github.Repository) ([]int64, error) {
	items, err := e.queries.ListMergingReadyItems(ctx, repository.FullName)
	if err != nil {
		return nil, err
	}
	var numbers []int64
	for _, item := range items {
		numbers = append(numbers, item.PullRequest)
	}
	return numbers, nil
}

// refuseMergeItem sets the reason of a refusal of GitHub on each open ready for review Inbox item of the issue of the
// task, and ends the merging state of each such item, also a dismissed one.
func (e *Engine) refuseMergeItem(ctx context.Context, task store.Task, reason string) error {
	e.mergeMu.Lock()
	defer e.mergeMu.Unlock()
	return e.setMergeItems(ctx, task, 0, reason)
}

// openReadyItems gives the open ready for review Inbox items of the issue of the task.
func (e *Engine) openReadyItems(ctx context.Context, task store.Task) ([]store.InboxItem, error) {
	items, err := e.queries.ListIssueInboxItems(ctx, store.ListIssueInboxItemsParams{Repository: task.Repository, Issue: task.Issue, Kind: readyForReviewKind})
	return slices.DeleteFunc(items, func(item store.InboxItem) bool { return item.DismissedAt.Valid }), err
}

// setMergeItems sets merging and the reason on each open ready for review Inbox item of the issue of the task. A
// dismissed item changes only to end its merging state. The caller must hold mergeMu.
func (e *Engine) setMergeItems(ctx context.Context, task store.Task, merging int64, reason string) error {
	items, err := e.queries.ListIssueInboxItems(ctx, store.ListIssueInboxItemsParams{Repository: task.Repository, Issue: task.Issue, Kind: readyForReviewKind})
	if err != nil {
		return err
	}
	for _, item := range items {
		if item.DismissedAt.Valid && (merging != 0 || item.Merging == 0) {
			continue
		}
		item, err := e.queries.SetInboxItemMerge(ctx, store.SetInboxItemMergeParams{Merging: merging, MergeRefusal: reason, ID: item.ID})
		if err != nil {
			return err
		}
		e.publish(Change{Inbox: &item})
	}
	return nil
}

// MergeInboxItem approves the pull request of the open ready for review Inbox item id with the user token of the Owner,
// marks the item as merging, and starts a poll at once. The poll merges the pull request (mergeApproved). It gives the
// changed item. It returns a refusal when the item is not open, when the task of its issue is not in ready_for_review
// with the pull request of the item, when a todo of the task blocks (blockedByTodos), when the pull request is not open, and when the Owner did not authorize the Mobius
// App. Requests take turns, so two requests at the same time give one review.
func (e *Engine) MergeInboxItem(ctx context.Context, id int64) (store.InboxItem, Record, error) {
	e.mergeMu.Lock()
	defer e.mergeMu.Unlock()
	item, err := e.queries.GetInboxItem(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return store.InboxItem{}, Record{}, ErrNoInboxItem
	}
	if err != nil {
		return store.InboxItem{}, Record{}, err
	}
	if item.DismissedAt.Valid || item.Kind != readyForReviewKind || item.Merging != 0 {
		return store.InboxItem{}, Record{}, refuse("This item is not waiting for a merge.")
	}
	task, err := e.queries.GetLiveTask(ctx, store.GetLiveTaskParams{Repository: item.Repository, Issue: item.Issue})
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return store.InboxItem{}, Record{}, err
	}
	if err != nil || task.State != "ready_for_review" || task.PullRequest.Int64 != item.PullRequest {
		return store.InboxItem{}, Record{}, refuse("The task of #%d is not ready for review.", item.Issue)
	}
	blocked, err := e.blockedByTodos(ctx, task)
	if err != nil {
		return store.InboxItem{}, Record{}, err
	}
	if blocked {
		return store.InboxItem{}, Record{}, refuse("Pull request #%d has open todos. Close them first.", item.PullRequest)
	}
	repository, err := e.repository(item.Repository)
	if err != nil {
		return store.InboxItem{}, Record{}, err
	}
	asOwner, err := e.github.AsOwner(ctx, repository)
	if err != nil {
		// The text tells the Owner how to authorize the Mobius App.
		return store.InboxItem{}, Record{}, refusal(err.Error())
	}
	pullRequest, err := repository.PullRequest(ctx, item.PullRequest)
	if err != nil {
		return store.InboxItem{}, Record{}, err
	}
	if pullRequest.GetState() != "open" {
		return store.InboxItem{}, Record{}, refuse("Pull request #%d is already merged or closed.", item.PullRequest)
	}
	ctx = context.WithoutCancel(ctx)
	if _, err := asOwner.Approve(ctx, item.PullRequest, pullRequest.GetHead().GetSHA()); err != nil {
		return store.InboxItem{}, Record{}, err
	}
	item, err = e.queries.SetInboxItemMerge(ctx, store.SetInboxItemMergeParams{Merging: 1, ID: id})
	if err != nil {
		return store.InboxItem{}, Record{}, err
	}
	e.publish(Change{Inbox: &item})
	select {
	case e.pollWake <- struct{}{}:
	default:
	}
	name := pullName(item.WorkstreamRepository, item.Repository, item.PullRequest, pullRequest.GetTitle())
	return item, recordIn(fmt.Sprintf("You started the merge of %s.", name), inboxChat(item)).withLinks(pullLink(name, item.Repository, item.PullRequest)), nil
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

// addInboxOwnerMessage adds text with the Inbox items, the selections and the voice of attachments as a display-only message of the
// Owner with the card of item to inboxChat(item). No agent gets it through the chat. A failed write only goes to the log,
// because the action has succeeded.
func (e *Engine) addInboxOwnerMessage(ctx context.Context, item store.InboxItem, text string, attachments Attachments) {
	if empty(text) && len(attachments.InboxItems) == 0 && len(attachments.Selections) == 0 {
		return
	}
	if _, err := e.addDisplayOnlyChatMessage(ctx, inboxChat(item), text, cardFirst(item, attachments.InboxItems), attachments.Selections, attachments.Voice, attachments.VoiceSeconds); err != nil {
		log.Printf("add an inbox message to the chat of %s #%d: %v", item.WorkstreamRepository, item.Workstream, err)
	}
}

// postInboxOwnerMessage adds text with the images, the Inbox items and the selections of attachments as a message of
// the Owner with the card of item to inboxChat(item). The agent of the chat gets it. A failed write only goes to the
// log, because the action has succeeded.
func (e *Engine) postInboxOwnerMessage(ctx context.Context, item store.InboxItem, text string, attachments Attachments) {
	err := e.postChat(ctx, inboxChat(item), ownerAuthor, rand.Text(), text, attachments.Images, cardFirst(item, attachments.InboxItems), attachments.Selections, attachments.Voice, attachments.VoiceSeconds)
	if err != nil {
		log.Printf("post an inbox message to the chat of %s #%d: %v", item.WorkstreamRepository, item.Workstream, err)
	}
}

// addInboxOwnerNote adds the note of a Done to the chat of item. A note with an image, an Inbox item or a selection is a
// message that the agent gets. Else it is a display-only message.
func (e *Engine) addInboxOwnerNote(ctx context.Context, item store.InboxItem, note string, attachments Attachments) {
	if attachments.Empty() {
		e.addInboxOwnerMessage(ctx, item, note, attachments)
		return
	}
	e.postInboxOwnerMessage(ctx, item, note, attachments)
}

// Dismiss removes the Inbox item id from the Inbox.
func (e *Engine) Dismiss(ctx context.Context, id int64) error {
	_, err := e.dismiss(ctx, id)
	return err
}

// dismiss dismisses the Inbox item id. The dismiss of a question or lost item of an issue adds the outgoing change of
// the state labels of that issue in the same transaction, and sends it.
func (e *Engine) dismiss(ctx context.Context, id int64) (store.InboxItem, error) {
	var item store.InboxItem
	var change int64
	err := e.inTx(ctx, func(q *store.Queries) error {
		var err error
		item, err = q.DismissInboxItem(ctx, store.DismissInboxItemParams{DismissedAt: sql.NullString{String: now(), Valid: true}, ID: id})
		if err != nil || item.Issue == 0 || item.Kind != questionKind && item.Kind != lostKind {
			return err
		}
		change, err = addStateLabelsChange(ctx, q, item.Repository, item.Issue)
		return err
	})
	if err != nil {
		return item, err
	}
	e.publish(Change{Inbox: &item})
	if change == 0 {
		return item, nil
	}
	return item, e.sendLabelsNow(ctx, item.Repository, change)
}

// DismissByOwner removes the Inbox item id at the request of the Owner, and gives the Record for the chat of the item. For a
// todo item, it also marks the todo as dismissed, and it returns a refusal when the item is not open or the todo is
// mandatory. It returns a refusal for an open owner action item, because the task waits for the action. For an item of a
// missing Workstream, it also stores that the Owner dismissed the kind for the organization, so the check adds no new item.
func (e *Engine) DismissByOwner(ctx context.Context, id int64) (Record, error) {
	found, err := e.queries.GetInboxItem(ctx, id)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return Record{}, err
	}
	if err == nil && found.Kind == todoKind {
		return e.dismissTodo(ctx, found)
	}
	if err == nil && found.Kind == ownerActionKind && !found.DismissedAt.Valid {
		return Record{}, refuse("Mark the action as done. The task waits for it.")
	}
	if err == nil && missingWorkstreamKind(found.Kind) {
		if err := e.dismissMissingWorkstream(ctx, found.Organization, found.Kind); err != nil {
			return Record{}, err
		}
	}
	item, err := e.dismiss(ctx, id)
	if err != nil {
		return Record{}, err
	}
	return e.dismissRecord(ctx, item), nil
}

// DoneInboxItem marks the todo or the action of the Owner of the open Inbox item id as done with note, and gives the
// changed item and a Record for its chat.
func (e *Engine) DoneInboxItem(ctx context.Context, id int64, note string, attachments Attachments) (store.InboxItem, Record, error) {
	item, err := e.queries.GetInboxItem(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return store.InboxItem{}, Record{}, ErrNoInboxItem
	}
	if err != nil {
		return store.InboxItem{}, Record{}, err
	}
	if item.Kind != todoKind && item.Kind != ownerActionKind || item.DismissedAt.Valid {
		return store.InboxItem{}, Record{}, refuse("This item is not an open todo or an open action of the Owner.")
	}
	if item.Kind == ownerActionKind {
		return e.doneOwnerAction(ctx, item, note, attachments)
	}
	ctx = context.WithoutCancel(ctx)
	if err := e.doneTodo(ctx, id, note); err != nil {
		return store.InboxItem{}, Record{}, err
	}
	if empty(note) {
		e.addInboxOwnerNote(ctx, item, note, attachments)
	} else {
		e.postInboxOwnerMessage(ctx, item, note, attachments)
	}
	done, err := e.queries.GetInboxItem(ctx, id)
	if err != nil {
		return store.InboxItem{}, Record{}, err
	}
	name, links := e.itemObject(ctx, item)
	return done, recordIn(fmt.Sprintf("You marked the todo \"%s\" of %s as done.", item.Title, name), inboxChat(item)).withLinks(links...), nil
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

func (e *Engine) dismissRecord(ctx context.Context, item store.InboxItem) Record {
	if item.Kind == leadFailedKind {
		start := failedMessageStart(item.Text)
		if start == "" {
			return recordIn("You dismissed a failed message.", inboxChat(item))
		}
		return recordIn(fmt.Sprintf("You dismissed the failed message \"%s\".", start), inboxChat(item))
	}
	return e.itemRecord(ctx, "dismissed", item)
}

func sendAgainRecord(item store.InboxItem) string {
	start := failedMessageStart(item.Text)
	if start == "" {
		return "You sent a failed message again."
	}
	return fmt.Sprintf("You sent the failed message \"%s\" again.", start)
}

// itemRecord gives the Record "You <verb> <item> of <object>." for the chat of item. The object is its pull request or its
// issue with the title. The Record has no object when item has neither. An item of an issue with the title of that issue
// names only the object.
func (e *Engine) itemRecord(ctx context.Context, verb string, item store.InboxItem) Record {
	name, links := e.itemObject(ctx, item)
	switch {
	case name == "":
		return recordIn(fmt.Sprintf("You %s %s.", verb, itemName(item)), inboxChat(item))
	case item.PullRequest == 0 && item.Title != "" && strings.HasSuffix(name, item.Title):
		return recordIn(fmt.Sprintf("You %s %s.", verb, name), inboxChat(item)).withLinks(links...)
	}
	return recordIn(fmt.Sprintf("You %s %s of %s.", verb, itemName(item), name), inboxChat(item)).withLinks(links...)
}

// itemName names item in a Record: its title in quotes, else the word "item" with its reason in quotes.
func itemName(item store.InboxItem) string {
	if item.Title != "" {
		return fmt.Sprintf("\"%s\"", item.Title)
	}
	return fmt.Sprintf("the item \"%s\"", item.Reason)
}
