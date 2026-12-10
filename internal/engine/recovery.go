package engine

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	gh "github.com/google/go-github/v93/github"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

const (
	workingLabel    = "mobius:working"
	needsHumanLabel = "mobius:needs-human"
	questionLabel   = "mobius:question"
	reviewLabel     = "mobius:review"
	lostText        = "Mobius lost the state of this task. Add mobius:ready to start again."
	findingsLost    = "The findings that the Lead kept for the next fix round are lost."
)

// handLostTasks continues the earlier task of each issue of repository that has mobius:needs-human, mobius:review or
// mobius:working and no live task, when its pull request is still open. Else it hands to a human each such issue that has
// mobius:working or mobius:review: the task is lost with the store. The send of the state labels gives the issue
// mobius:needs-human, because the issue has an open lost Inbox item. It reads these labels from GitHub, because the
// task is lost with the store. An issue with a pending change of the state labels is no lost task: its task ended or
// changed, and the send writes the labels.
func (e *Engine) handLostTasks(ctx context.Context, repository github.Repository) error {
	for _, label := range []string{needsHumanLabel, reviewLabel, workingLabel} {
		if err := e.handLostTasksWith(ctx, repository, label); err != nil {
			return err
		}
	}
	return nil
}

func (e *Engine) handLostTasksWith(ctx context.Context, repository github.Repository, label string) error {
	issues, err := repository.OpenIssuesWithLabel(ctx, label)
	if err != nil {
		return err
	}
	for _, issue := range issues {
		number := int64(issue.GetNumber())
		_, err := e.queries.GetLiveTask(ctx, store.GetLiveTaskParams{Repository: repository.FullName, Issue: number})
		if err == nil {
			continue
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		writing, err := e.stateLabelsPending(ctx, repository.FullName, number)
		if err != nil {
			return err
		}
		if writing {
			continue
		}
		recovered, err := e.recoverTask(ctx, repository, issue, label)
		if err != nil {
			return err
		}
		if recovered || label == needsHumanLabel {
			continue
		}
		workstreamRepository, workstream, err := e.workstreamOf(ctx, repository, number)
		if err != nil {
			return err
		}
		if err := e.addLostItem(ctx, repository, issue, workstreamRepository, workstream); err != nil {
			return err
		}
		if err := e.postComment(ctx, repository, number, lostText); err != nil {
			return err
		}
	}
	return nil
}

// addLostItem adds the lost Inbox item of the issue and the outgoing change of its state labels in one transaction, and
// sends the change.
func (e *Engine) addLostItem(ctx context.Context, repository github.Repository, issue *gh.Issue, workstreamRepository string, workstream int64) error {
	var item store.InboxItem
	var change int64
	err := e.inTx(ctx, func(q *store.Queries) error {
		var err error
		item, err = q.AddInboxItem(ctx, store.AddInboxItemParams{
			Kind:                 lostKind,
			Organization:         repository.Owner(),
			Repository:           repository.FullName,
			WorkstreamRepository: workstreamRepository,
			Workstream:           workstream,
			Issue:                int64(issue.GetNumber()),
			Title:                issue.GetTitle(),
			Reason:               "Mobius lost the task",
			Text:                 lostText,
			Link:                 issue.GetHTMLURL(),
			Time:                 now(),
		})
		if err != nil {
			return err
		}
		change, err = addStateLabelsChange(ctx, q, repository.FullName, int64(issue.GetNumber()))
		return err
	})
	if err != nil {
		return err
	}
	e.publish(Change{Inbox: &item})
	return e.sendNow(ctx, repository, change)
}

// endedTaskToContinue gives the newest ended task of the issue number that has a branch and a pull request, when
// Mobius can continue it: the pull request is open with the branch of the task as its head, and the Workstream issue is
// open. A pull request closes when its head branch is deleted.
func (e *Engine) endedTaskToContinue(ctx context.Context, repository github.Repository, number int64) (store.Task, bool, error) {
	task, err := e.queries.GetEndedTaskWithPullRequest(ctx, store.GetEndedTaskWithPullRequestParams{Repository: repository.FullName, Issue: number})
	if errors.Is(err, sql.ErrNoRows) {
		return store.Task{}, false, nil
	}
	if err != nil {
		return store.Task{}, false, err
	}
	pullRequest, err := repository.PullRequest(ctx, task.PullRequest.Int64)
	if err != nil {
		return store.Task{}, false, readFailure{err}
	}
	if pullRequest.GetState() != "open" || pullRequest.GetHead().GetRef() != task.Branch.String {
		return store.Task{}, false, nil
	}
	workstreamRepository, workstream, err := e.workstreamOf(ctx, repository, number)
	if err != nil || workstream == 0 || workstreamRepository != task.WorkstreamRepository || workstream != task.Workstream {
		return store.Task{}, false, err
	}
	source, err := e.repository(workstreamRepository)
	if err != nil {
		return store.Task{}, false, err
	}
	issue, err := source.Issue(ctx, workstream)
	if err != nil {
		return store.Task{}, false, readFailure{err}
	}
	return task, issue.GetState() == "open", nil
}

// recoverTask opens the earlier task of the issue again, in the state that the label of the issue and the state before
// the end give. It tells if the task is live again. It gives false when no task fits or when the task reached
// max_worker_restarts recoveries.
func (e *Engine) recoverTask(ctx context.Context, repository github.Repository, issue *gh.Issue, label string) (bool, error) {
	task, found, err := e.endedTaskToContinue(ctx, repository, int64(issue.GetNumber()))
	if err != nil || !found {
		return false, err
	}
	state := "ready_for_review"
	switch label {
	case needsHumanLabel:
		state = "needs_human"
	case workingLabel:
		if state, err = e.stateBeforeEnd(ctx, task.ID); err != nil {
			return false, err
		}
	}
	params := store.RecoverTaskParams{State: state, ID: task.ID, Max: int64(e.config.MaxWorkerRestarts)}
	recovered, err := e.writeTask(ctx, task.ID, func(q *store.Queries) (int64, error) { return q.RecoverTask(ctx, params) })
	if err != nil || recovered == 0 {
		return false, err
	}
	issueName, issueLink := taskEventName(task, issue.GetTitle())
	prName, prLink := pullEventName(task, task.PullRequest.Int64, issue.GetTitle())
	text := fmt.Sprintf("%s recovery of %s: Mobius restarted and found no live task. Mobius continued the task in %s with the branch %s and %s (recovery %d of %d). %s",
		time.Now().UTC().Format(timeFormat), issueName, state, task.Branch.String, prName, task.Recoveries+1, e.config.MaxWorkerRestarts, findingsLost)
	e.publish(Change{Workstreams: true})
	return true, e.addLeadEvent(ctx, task.WorkstreamRepository, task.Workstream, task.Repository, sql.NullInt64{Int64: task.Issue, Valid: true}, "recovery", text, issueLink, prLink)
}

// stateBeforeEnd gives the state that the task had before its end, when the task can go on from it. Else it gives checks.
func (e *Engine) stateBeforeEnd(ctx context.Context, task int64) (string, error) {
	state, err := e.queries.GetLastTaskState(ctx, task)
	if errors.Is(err, sql.ErrNoRows) {
		return "checks", nil
	}
	if err != nil {
		return "", err
	}
	switch state {
	case "queued", "working", "reviewed", "checks", "approval":
		return state, nil
	}
	return "checks", nil
}

// continueEndedTask opens the ended task again in the state stopped, because the Owner continued the issue, and
// continues it as resume says. The limit of recoveries does not apply.
func (e *Engine) continueEndedTask(ctx context.Context, repository github.Repository, issue *gh.Issue, task store.Task, actor string) error {
	reopened, err := e.writeTask(ctx, task.ID, func(q *store.Queries) (int64, error) { return q.ContinueEndedTask(ctx, task.ID) })
	if err != nil {
		return err
	}
	if reopened > 0 {
		e.publish(Change{Workstreams: true})
		issueName, issueLink := taskEventName(task, issue.GetTitle())
		prName, prLink := pullEventName(task, task.PullRequest.Int64, issue.GetTitle())
		text := fmt.Sprintf("%s recovery of %s: the Owner continued the issue, and it had no live task. Mobius continued the earlier task with the branch %s and %s. %s",
			time.Now().UTC().Format(timeFormat), issueName, task.Branch.String, prName, findingsLost)
		if err := e.addLeadEvent(ctx, task.WorkstreamRepository, task.Workstream, task.Repository, sql.NullInt64{Int64: task.Issue, Valid: true}, "recovery", text, issueLink, prLink); err != nil {
			return err
		}
	}
	task.State, task.Recoveries = "stopped", 0
	return e.resume(ctx, repository, issue, task, actor)
}
