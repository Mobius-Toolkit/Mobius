package engine

import (
	"context"
	"database/sql"
	"net/http"

	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// inboxItemWire is the JSON form of an Inbox item in the routes between the Go host and the Bun server program.
type inboxItemWire struct {
	ID                   int64   `json:"id"`
	Kind                 string  `json:"kind"`
	Organization         string  `json:"organization"`
	Repository           string  `json:"repository"`
	WorkstreamRepository string  `json:"workstreamRepository"`
	Workstream           int64   `json:"workstream"`
	Issue                int64   `json:"issue"`
	PullRequest          int64   `json:"pullRequest"`
	Title                string  `json:"title"`
	Reason               string  `json:"reason"`
	Text                 string  `json:"text"`
	Link                 string  `json:"link"`
	Time                 string  `json:"time"`
	DismissedAt          *string `json:"dismissedAt"`
	ReportLink           string  `json:"reportLink"`
	ChatMessage          *int64  `json:"chatMessage"`
	Merging              int64   `json:"merging"`
	MergeRefusal         string  `json:"mergeRefusal"`
	Questions            string  `json:"questions"`
	Answer               string  `json:"answer"`
	Withdrawn            int64   `json:"withdrawn"`
	Metadata             string  `json:"metadata"`
	AnsweredInChat       int64   `json:"answeredInChat"`
}

func (w inboxItemWire) item() store.InboxItem {
	item := store.InboxItem{
		ID:                   w.ID,
		Kind:                 w.Kind,
		Organization:         w.Organization,
		Repository:           w.Repository,
		WorkstreamRepository: w.WorkstreamRepository,
		Workstream:           w.Workstream,
		Issue:                w.Issue,
		PullRequest:          w.PullRequest,
		Title:                w.Title,
		Reason:               w.Reason,
		Text:                 w.Text,
		Link:                 w.Link,
		Time:                 w.Time,
		ReportLink:           w.ReportLink,
		Merging:              w.Merging,
		MergeRefusal:         w.MergeRefusal,
		Questions:            w.Questions,
		Answer:               w.Answer,
		Withdrawn:            w.Withdrawn,
		Metadata:             w.Metadata,
		AnsweredInChat:       w.AnsweredInChat,
	}
	if w.DismissedAt != nil {
		item.DismissedAt = sql.NullString{String: *w.DismissedAt, Valid: true}
	}
	if w.ChatMessage != nil {
		item.ChatMessage = sql.NullInt64{Int64: *w.ChatMessage, Valid: true}
	}
	return item
}

func inboxItemsOfWire(wires []inboxItemWire) []store.InboxItem {
	items := make([]store.InboxItem, 0, len(wires))
	for _, wire := range wires {
		items = append(items, wire.item())
	}
	return items
}

// inboxCall calls the Inbox of the Bun server program.
func (e *Engine) inboxCall(ctx context.Context, path string, request, answer any) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/inbox/"+path, request, answer)
}

// addInboxItem adds the Inbox item at the time now, and sends it to the listeners. The Bun server program adds it.
func (e *Engine) addInboxItem(ctx context.Context, params store.AddInboxItemParams) error {
	request := map[string]any{
		"kind":                 params.Kind,
		"organization":         params.Organization,
		"repository":           params.Repository,
		"workstreamRepository": params.WorkstreamRepository,
		"workstream":           params.Workstream,
		"issue":                params.Issue,
		"pullRequest":          params.PullRequest,
		"title":                params.Title,
		"reason":               params.Reason,
		"text":                 params.Text,
		"link":                 params.Link,
		"merging":              params.Merging,
		"questions":            params.Questions,
	}
	if params.ChatMessage.Valid {
		request["chatMessage"] = params.ChatMessage.Int64
	}
	return e.inboxCall(ctx, "add", request, nil)
}

// askQuestion replaces the open question items of the issue with a new question item with its chat message, and adds
// the outgoing change of the comment and the outgoing change of the state labels in one transaction. It gives the ids
// of both changes. The Bun server program does it.
func (e *Engine) askQuestion(ctx context.Context, params store.AddInboxItemParams, comment string) (int64, int64, error) {
	var answer struct {
		Comment int64 `json:"comment"`
		Labels  int64 `json:"labels"`
	}
	err := e.inboxCall(ctx, "ask", map[string]any{
		"organization":         params.Organization,
		"repository":           params.Repository,
		"workstreamRepository": params.WorkstreamRepository,
		"workstream":           params.Workstream,
		"issue":                params.Issue,
		"title":                params.Title,
		"text":                 params.Text,
		"questions":            params.Questions,
		"link":                 params.Link,
		"comment":              comment,
	}, &answer)
	return answer.Comment, answer.Labels, err
}

// Dismiss removes the Inbox item id from the Inbox.
func (e *Engine) Dismiss(ctx context.Context, id int64) error {
	_, err := e.dismiss(ctx, id)
	return err
}

// dismiss dismisses the Inbox item id. The dismiss of a question or lost item of an issue adds the outgoing change of
// the state labels of that issue in the same transaction, and sends it. The Bun server program does it.
func (e *Engine) dismiss(ctx context.Context, id int64) (store.InboxItem, error) {
	if err := e.inboxCall(ctx, "dismiss", map[string]any{"id": id}, nil); err != nil {
		return store.InboxItem{}, err
	}
	return e.queries.GetInboxItem(ctx, id)
}

// dismissIssueItems dismisses each Inbox item of the kinds that is open on the issue number of repository.
func (e *Engine) dismissIssueItems(ctx context.Context, repository string, number int64, kinds ...string) error {
	return e.inboxCall(ctx, "dismiss-issue-items", map[string]any{"repository": repository, "issue": number, "kinds": kinds}, nil)
}

// openIssueItems gives each open Inbox item of the kinds on the issue number of repository.
func (e *Engine) openIssueItems(ctx context.Context, repository string, number int64, kinds ...string) ([]store.InboxItem, error) {
	var answer struct {
		Items []inboxItemWire `json:"items"`
	}
	err := e.inboxCall(ctx, "open-issue-items", map[string]any{"repository": repository, "issue": number, "kinds": kinds}, &answer)
	return inboxItemsOfWire(answer.Items), err
}

// hasOpenQuestion tells if the issue number of repository has an open question Inbox item.
func (e *Engine) hasOpenQuestion(ctx context.Context, repository string, number int64) (bool, error) {
	var answer struct {
		Has bool `json:"has"`
	}
	err := e.inboxCall(ctx, "has-open-question", map[string]any{"repository": repository, "issue": number}, &answer)
	return answer.Has, err
}

// reopenStoppedItem opens the newest stopped item of the issue of the question item again, when it needs that.
func (e *Engine) reopenStoppedItem(ctx context.Context, question store.InboxItem) error {
	return e.inboxCall(ctx, "reopen-stopped", map[string]any{"id": question.ID}, nil)
}

// closeInboxItems dismisses each Inbox item of repository whose action of the Owner is done.
func (e *Engine) closeInboxItems(ctx context.Context, repository string) error {
	return e.inboxCall(ctx, "close", map[string]any{"repository": repository}, nil)
}

// mergingPullRequests gives the numbers of the pull requests of the ready for review Inbox items of repository in the
// merging state.
func (e *Engine) mergingPullRequests(ctx context.Context, repository string) ([]int64, error) {
	var answer struct {
		Numbers []int64 `json:"numbers"`
	}
	err := e.inboxCall(ctx, "merging-pull-requests", map[string]any{"repository": repository}, &answer)
	return answer.Numbers, err
}

// openReadyItems gives the open ready for review Inbox items of the issue of the task.
func (e *Engine) openReadyItems(ctx context.Context, task store.Task) ([]store.InboxItem, error) {
	var answer struct {
		Items []inboxItemWire `json:"items"`
	}
	err := e.inboxCall(ctx, "open-ready-items", map[string]any{"repository": task.Repository, "issue": task.Issue}, &answer)
	return inboxItemsOfWire(answer.Items), err
}

// setMergeItems sets merging and the reason on each open ready for review Inbox item of the issue of the task. A
// dismissed item changes only to end its merging state.
func (e *Engine) setMergeItems(ctx context.Context, task store.Task, merging int64, reason string) error {
	return e.inboxCall(ctx, "set-merge", map[string]any{"repository": task.Repository, "issue": task.Issue, "merging": merging, "reason": reason}, nil)
}

// startMergeItems sets merging on each open ready for review Inbox item of the issue of the task in one transaction of
// the Bun server program, when no such item is merging and each has the reason that the caller read before its GitHub
// call. It tells if it set the items.
func (e *Engine) startMergeItems(ctx context.Context, task store.Task, readReason string) (bool, error) {
	var answer struct {
		Applied bool `json:"applied"`
	}
	err := e.inboxCall(ctx, "set-merge", map[string]any{"repository": task.Repository, "issue": task.Issue, "merging": 1, "reason": "", "unchangedFrom": readReason}, &answer)
	return answer.Applied, err
}

// refuseMergeItem sets the reason of a refusal of GitHub on each open ready for review Inbox item of the issue of the
// task, and ends the merging state of each such item, also a dismissed one.
func (e *Engine) refuseMergeItem(ctx context.Context, task store.Task, reason string) error {
	return e.setMergeItems(ctx, task, 0, reason)
}
