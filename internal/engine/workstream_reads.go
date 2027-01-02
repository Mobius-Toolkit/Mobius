package engine

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"time"

	gh "github.com/google/go-github/v93/github"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// treeIssue is an issue of the tree of a Workstream, with the values of its row in issues.
type treeIssue struct {
	number int64
	title  string
	state  string
	author string
	kind   string
	labels []string
	triage bool
	// blocked is true when the issue has an open blocker.
	blocked bool
}

// walkTasks calls visit for each issue of the tree of the Workstream number of repository, depth first in the order of
// the tree, with the repository of the issue. The tree is the rows of issues, so a nested Workstream and the issues
// below it are no part of it. An issue in a repository that the App cannot read, the issues below it, and an issue with
// no number are no tasks. When visit gives true, the walk ends and walkTasks gives true.
func (e *Engine) walkTasks(ctx context.Context, repository github.Repository, number int64, visit func(github.Repository, treeIssue) (bool, error)) (bool, error) {
	var rows []store.ListCopiedTreeRow
	var blockedIDs []int64
	err := e.readTx(ctx, func(q *store.Queries) error {
		var err error
		rows, err = q.ListCopiedTree(ctx, store.ListCopiedTreeParams{Repository: repository.FullName, Number: number})
		if err != nil {
			return err
		}
		blockedIDs, err = q.ListOpenBlockedIssues(ctx, store.ListOpenBlockedIssuesParams{Repository: repository.FullName, Number: number})
		return err
	})
	if err != nil {
		return false, err
	}
	tree, err := orderTree(rows)
	if err != nil {
		return false, err
	}
	skipped := map[int64]bool{}
	for _, row := range tree {
		source, ok := e.namedRepository(row.IssueRepository, repository)
		if !ok || row.Parent.Valid && skipped[row.Parent.Int64] {
			skipped[row.ID] = true
			continue
		}
		if row.Number == 0 {
			continue
		}
		issue := treeIssue{
			number:  row.Number,
			title:   row.Title,
			state:   row.State,
			author:  row.Author,
			kind:    row.Kind,
			labels:  row.labels,
			triage:  row.Triage,
			blocked: slices.Contains(blockedIDs, row.ID),
		}
		if done, err := visit(source, issue); err != nil || done {
			return done, err
		}
	}
	return false, nil
}

// stopWorkstream stops the Lead and ends the live tasks of the Workstream. The queued events of the Lead go to no
// later Lead.
func (e *Engine) stopWorkstream(ctx context.Context, repository github.Repository, workstream int64) error {
	e.stopLead(repository.FullName, workstream)
	err := e.queries.DeliverLeadEvents(ctx, store.DeliverLeadEventsParams{
		DeliveredAt: sql.NullString{String: now(), Valid: true},
		Repository:  repository.FullName,
		Workstream:  workstream,
	})
	if err != nil {
		return err
	}
	tasks, err := e.queries.ListWorkstreamLiveTasks(ctx, store.ListWorkstreamLiveTasksParams{WorkstreamRepository: repository.FullName, Workstream: workstream})
	if err != nil {
		return err
	}
	for _, task := range tasks {
		source, err := e.repository(task.Repository)
		if err != nil {
			return err
		}
		if err := e.endTask(ctx, source, task); err != nil {
			return err
		}
	}
	return nil
}

// hasWork tells if the Workstream has a Lead or live tasks. An issue that lost mobius:workstream can still have them.
func (e *Engine) hasWork(ctx context.Context, repository string, workstream int64) (bool, error) {
	if e.hasLead(repository, workstream) {
		return true, nil
	}
	tasks, err := e.queries.ListWorkstreamLiveTasks(ctx, store.ListWorkstreamLiveTasksParams{WorkstreamRepository: repository, Workstream: workstream})
	return len(tasks) > 0, err
}

// SetLevel sets the Autopilot level of the Workstream number of repository with title, and acts at once. The send of
// the outgoing changes writes the labels.
func (e *Engine) SetLevel(ctx context.Context, repository string, number int64, title, level string) error {
	e.levelMu.Lock()
	defer e.levelMu.Unlock()
	if err := e.changeLevel(ctx, repository, number, title, level, "the Owner"); err != nil {
		return err
	}
	return e.applyLevel(ctx, repository, number, level)
}

// The Autopilot levels. mobius:autopilot is the start part of a level, and mobius:auto-merge is the merge part.
const (
	levelOff           = "off"
	levelStart         = "start"
	levelMerge         = "merge"
	levelStartAndMerge = "start_and_merge"
)

// AutopilotLevel gives the level of mobius:autopilot and mobius:auto-merge.
func AutopilotLevel(autopilot, autoMerge bool) string {
	switch {
	case autopilot && autoMerge:
		return levelStartAndMerge
	case autopilot:
		return levelStart
	case autoMerge:
		return levelMerge
	}
	return levelOff
}

func startsTasks(level string) bool {
	return level == levelStart || level == levelStartAndMerge
}

func mergesPullRequests(level string) bool {
	return level == levelMerge || level == levelStartAndMerge
}

// workstreamLevel gives the Autopilot level of the copy for the Workstream number.
func (e *Engine) workstreamLevel(ctx context.Context, repository string, number int64) (string, error) {
	row, err := e.queries.GetCopiedAutopilot(ctx, store.GetCopiedAutopilotParams{Repository: repository, Number: number})
	if errors.Is(err, sql.ErrNoRows) {
		return levelOff, nil
	}
	return AutopilotLevel(row.Autopilot, row.AutoMerge), err
}

// eventText gives the text of a Lead event about the issue with the reference ref, for example "creation of
// Workstream", with the quoted body, for example the body of the issue or of a comment.
func eventText(t time.Time, what, ref string, issue *gh.Issue, actor, body string) string {
	return fmt.Sprintf("%s %s %s \"%s\" by @%s:\n\n%s", t.UTC().Format(timeFormat), what, ref, issue.GetTitle(), actor, quote(body))
}

// eventRef gives the reference of an issue or a pull request in the repository in a Lead event text of the
// Workstream in workstreamRepository: #N in the Workstream repository, else owner/name#N.
func eventRef(workstreamRepository, repository string, number int64) string {
	if repository == workstreamRepository {
		return fmt.Sprintf("#%d", number)
	}
	return fmt.Sprintf("%s#%d", repository, number)
}

// taskEventRef gives the reference of an issue or a pull request of the task, as eventRef does.
func taskEventRef(task store.Task, number int64) string {
	return eventRef(task.WorkstreamRepository, task.Repository, number)
}
