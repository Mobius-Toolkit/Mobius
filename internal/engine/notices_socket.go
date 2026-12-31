package engine

import (
	"context"
	"database/sql"
	"errors"

	"github.com/Mobius-Toolkit/Mobius/internal/store"
	gh "github.com/google/go-github/v93/github"
)

// PublishInboxItem sends the Inbox item to the listeners.
func (e *Engine) PublishInboxItem(ctx context.Context, id int64) error {
	item, err := e.queries.GetInboxItem(ctx, id)
	if err != nil {
		return err
	}
	e.publish(Change{Inbox: &item})
	return nil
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

// PublishMessage sends the chat message to the listeners.
func (e *Engine) PublishMessage(ctx context.Context, id int64) error {
	message, err := e.queries.GetChatMessage(ctx, id)
	if err != nil {
		return err
	}
	e.publish(Change{Message: &message})
	return nil
}

// PublishUnread sends the unread count of the chat key to the listeners.
func (e *Engine) PublishUnread(ctx context.Context, key ChatKey) error {
	return e.publishUnread(ctx, key)
}

// SendLabels sends the outgoing change id of the state labels of the repository. A repository that the Mobius App
// cannot reach keeps the change pending.
func (e *Engine) SendLabels(ctx context.Context, repository string, id int64) error {
	return e.sendLabelsNow(ctx, repository, id)
}
