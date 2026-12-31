package engine

import (
	"context"
	"database/sql"
	"errors"

	"github.com/Mobius-Toolkit/Mobius/internal/store"
	gh "github.com/google/go-github/v93/github"
)

// InboxItemSpec is the JSON form of a new Inbox item in the route between the Go host and the Bun server program.
type InboxItemSpec struct {
	Kind                 string `json:"kind"`
	Organization         string `json:"organization"`
	Repository           string `json:"repository"`
	WorkstreamRepository string `json:"workstreamRepository"`
	Workstream           int64  `json:"workstream"`
	Issue                int64  `json:"issue"`
	PullRequest          int64  `json:"pullRequest"`
	Title                string `json:"title"`
	Reason               string `json:"reason"`
	Text                 string `json:"text"`
	Link                 string `json:"link"`
}

// AddInboxItem adds an Inbox item for the Bun server program.
func (e *Engine) AddInboxItem(ctx context.Context, spec InboxItemSpec) error {
	return e.addInboxItem(ctx, store.AddInboxItemParams{
		Kind:                 spec.Kind,
		Organization:         spec.Organization,
		Repository:           spec.Repository,
		WorkstreamRepository: spec.WorkstreamRepository,
		Workstream:           spec.Workstream,
		Issue:                spec.Issue,
		PullRequest:          spec.PullRequest,
		Title:                spec.Title,
		Reason:               spec.Reason,
		Text:                 spec.Text,
		Link:                 spec.Link,
	})
}

// PublishInboxItem sends the Inbox item to the listeners again, unless the Owner dismissed it.
func (e *Engine) PublishInboxItem(ctx context.Context, id int64) error {
	item, err := e.queries.GetInboxItem(ctx, id)
	if err != nil {
		return err
	}
	if !item.DismissedAt.Valid {
		e.publish(Change{Inbox: &item})
	}
	return nil
}

// PublishReadyItems sends each open ready for review Inbox item of the task to the listeners again.
func (e *Engine) PublishReadyItems(ctx context.Context, taskID int64) error {
	task, err := e.queries.GetTask(ctx, taskID)
	if err != nil {
		return err
	}
	items, err := e.openReadyItems(ctx, task)
	for _, item := range items {
		e.publish(Change{Inbox: &item})
	}
	return err
}

// SetMergeItems sets merging and the merge refusal reason on each open ready for review Inbox item of the issue.
func (e *Engine) SetMergeItems(ctx context.Context, repository string, issue, merging int64, reason string) error {
	e.mergeMu.Lock()
	defer e.mergeMu.Unlock()
	return e.setMergeItems(ctx, store.Task{Repository: repository, Issue: issue}, merging, reason)
}

// ApproveWaitingTask gives autoApprove to the task when it waits for a merge with an open pull request.
func (e *Engine) ApproveWaitingTask(ctx context.Context, taskID int64) error {
	task, err := e.queries.GetTask(ctx, taskID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	return e.approveWaitingTask(ctx, task)
}

// QuestionSpec is the JSON form of a new question item of the Coordinator in the route between the Go host and the Bun
// server program. Questions is the stored JSON of the questions, or an empty text.
type QuestionSpec struct {
	Organization string `json:"organization"`
	Title        string `json:"title"`
	Reason       string `json:"reason"`
	Text         string `json:"text"`
	Questions    string `json:"questions"`
}

// AddQuestion adds a question item with its chat message for the Bun server program, and gives its id.
func (e *Engine) AddQuestion(ctx context.Context, spec QuestionSpec) (int64, error) {
	item, err := e.addQuestion(ctx, store.AddInboxItemParams{
		Kind:         questionKind,
		Organization: spec.Organization,
		Title:        spec.Title,
		Reason:       spec.Reason,
		Text:         spec.Text,
		Questions:    spec.Questions,
	})
	return item.ID, err
}

// DismissIssueItems dismisses each open Inbox item of the kind on the issue of the repository.
func (e *Engine) DismissIssueItems(ctx context.Context, repository string, issue int64, kind string) error {
	return e.dismissIssueItems(ctx, repository, issue, kind)
}

// AddStopEvent adds the Lead event of a stop notice of the task, with the links of the names that text has.
func (e *Engine) AddStopEvent(ctx context.Context, taskID int64, title, kind, text string) error {
	task, err := e.queries.GetTask(ctx, taskID)
	if err != nil {
		return err
	}
	return e.addLeadEvent(ctx, task.WorkstreamRepository, task.Workstream, task.Repository, sql.NullInt64{Int64: task.Issue, Valid: true}, kind, text, stopLinks(task, title, text)...)
}

// PostComment adds a comment on the issue or the pull request number of the repository, and sends it at once.
func (e *Engine) PostComment(ctx context.Context, repository string, number int64, text string) error {
	found, err := e.repository(repository)
	if err != nil {
		return err
	}
	return e.postComment(ctx, found, number, text)
}

// HasMaintenance tells if the organization has an open Maintenance Workstream. An organization with no issue repository
// has none.
func (e *Engine) HasMaintenance(ctx context.Context, organization string) (bool, error) {
	maintenance, err := e.organizationMaintenance(ctx, organization)
	if err != nil && !Refused(err) {
		return false, err
	}
	return err == nil && maintenance.number != 0, nil
}

// WithdrawQuestion marks the Inbox item id as withdrawn and dismisses it.
func (e *Engine) WithdrawQuestion(ctx context.Context, id int64) error {
	if err := e.queries.SetInboxItemWithdrawn(ctx, id); err != nil {
		return err
	}
	return e.Dismiss(ctx, id)
}

// WithdrawAction withdraws the pending action id and dismisses its Inbox item. It gives false when the action runs or the
// Owner decided it.
func (e *Engine) WithdrawAction(ctx context.Context, id int64) (bool, error) {
	action, err := e.queries.WithdrawPendingAction(ctx, store.WithdrawPendingActionParams{DecidedAt: sql.NullString{String: now(), Valid: true}, ID: id})
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if _, err := e.dismissAction(ctx, action); err != nil {
		return false, err
	}
	e.publish(Change{Action: &action})
	return true, nil
}

// StopTriager stops the Triager of the issue number of the repository, and ends its turn in the database.
func (e *Engine) StopTriager(ctx context.Context, repository string, number int64) error {
	found, err := e.repository(repository)
	if err != nil {
		return err
	}
	return e.stopTriager(ctx, found, number)
}

// RestartTriager starts the Triager of the issue number of the repository again.
func (e *Engine) RestartTriager(ctx context.Context, repository string, number int64) error {
	found, err := e.repository(repository)
	if err != nil {
		return err
	}
	return e.restartTriager(ctx, found, number)
}

// Triaging tells if the issue with the state and the labels is open, is no bucket, and has the triage state and no
// Workstream in issues.
func (e *Engine) Triaging(ctx context.Context, repository string, number int64, state string, labels []string) (bool, error) {
	found, err := e.repository(repository)
	if err != nil {
		return false, err
	}
	issue := &gh.Issue{Number: new(int(number)), State: &state}
	for _, label := range labels {
		issue.Labels = append(issue.Labels, &gh.Label{Name: label})
	}
	return e.triaging(ctx, found, issue)
}

// SendOutgoing sends the outgoing change id of the repository.
func (e *Engine) SendOutgoing(ctx context.Context, repository string, id int64) error {
	found, err := e.repository(repository)
	if err != nil {
		return err
	}
	return e.sendNow(ctx, found, id)
}
