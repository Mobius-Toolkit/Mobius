package engine

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	gh "github.com/google/go-github/v93/github"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// WorkstreamDetails is what the local copy knows about an open Workstream.
type WorkstreamDetails struct {
	CreatedAt      time.Time
	CompletedTasks int64
	OpenTasks      int64
	Evergreen      bool
	Maintenance    bool
	Skills         bool
	// Lead is the binding of the next Lead session of the Workstream.
	Lead NextSetting
	// Operator is the binding of the next Operator session of the Workstream.
	Operator NextSetting
	// Implementer is the binding of the next Implementer session of a task with no setting of its own.
	Implementer NextSetting
	// McpServers are the ids of the MCP servers that the Owner selected for the Workstream, in name order of the servers.
	McpServers []int64
}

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

// copiedTask is an issue or a bucket in the copied tree of a Workstream.
type copiedTask struct {
	repository string
	number     int64
	title      string
	state      string
	url        string
	bucket     bool
	kind       string
}

// afterCopiedTasksTree is a hook of the tests. copiedTasks calls it after ListCopiedTree.
var afterCopiedTasksTree func()

// copiedTasks gives the buckets of the Workstream number of repository, and then the issues of its copied tree in the
// order of the tree. It leaves out an issue in a repository that the App cannot read. It keeps a bucket, because
// closeWorkstream closes it.
func (e *Engine) copiedTasks(ctx context.Context, repository github.Repository, number int64) ([]copiedTask, error) {
	var rows []store.ListCopiedTreeRow
	var storedBuckets string
	err := e.readTx(ctx, func(q *store.Queries) error {
		var err error
		rows, err = q.ListCopiedTree(ctx, store.ListCopiedTreeParams{Repository: repository.FullName, Number: number})
		if err != nil {
			return err
		}
		if afterCopiedTasksTree != nil {
			afterCopiedTasksTree()
		}
		storedBuckets, err = q.GetCopiedBuckets(ctx, store.GetCopiedBucketsParams{Repository: repository.FullName, Number: number})
		return err
	})
	if err != nil {
		return nil, err
	}
	tree, err := orderTree(rows)
	if err != nil {
		return nil, err
	}
	var buckets []copiedBucket
	if err := json.Unmarshal([]byte(storedBuckets), &buckets); err != nil {
		return nil, err
	}
	var tasks []copiedTask
	for _, bucket := range buckets {
		tasks = append(tasks, copiedTask{repository: repository.FullName, number: bucket.Number, title: bucket.Title, state: bucket.State, url: issueLink(repository.FullName, bucket.Number), bucket: true})
	}
	for _, row := range tree {
		if row.Number == 0 {
			continue
		}
		source, ok := e.namedRepository(row.IssueRepository, repository)
		if !ok {
			continue
		}
		tasks = append(tasks, copiedTask{repository: source.FullName, number: row.Number, title: row.Title, state: row.State, url: issueLink(source.FullName, row.Number), kind: row.Kind})
	}
	return tasks, nil
}

// WorkstreamDetails reads the open Workstream number of repository from the local copy. A task is an issue in the
// sub-issue tree of the Workstream, also an issue of another repository. A Project, a nested Workstream and the issues
// below a nested Workstream are no tasks.
func (e *Engine) WorkstreamDetails(ctx context.Context, repositoryName string, number int64) (WorkstreamDetails, error) {
	repository, err := e.repository(repositoryName)
	if err != nil {
		return WorkstreamDetails{}, err
	}
	copied, err := e.queries.GetCopiedWorkstream(ctx, store.GetCopiedWorkstreamParams{Repository: repository.FullName, Number: number})
	if errors.Is(err, sql.ErrNoRows) {
		return WorkstreamDetails{}, refuse("The issue is not an open Workstream.")
	}
	if err != nil {
		return WorkstreamDetails{}, err
	}
	createdAt, err := time.Parse(time.RFC3339Nano, copied.CreatedAt)
	if err != nil {
		return WorkstreamDetails{}, err
	}
	tasks, err := e.copiedTasks(ctx, repository, number)
	if err != nil {
		return WorkstreamDetails{}, err
	}
	details := WorkstreamDetails{CreatedAt: createdAt, Evergreen: copied.Evergreen, Maintenance: copied.Maintenance, Skills: copied.Skills}
	if details.Lead, err = e.nextSetting(ctx, "lead", repository.FullName, number); err != nil {
		return WorkstreamDetails{}, err
	}
	if details.Operator, err = e.nextSetting(ctx, "operator", repository.FullName, number); err != nil {
		return WorkstreamDetails{}, err
	}
	if details.Implementer, err = e.nextSetting(ctx, "implementer", repository.FullName, number); err != nil {
		return WorkstreamDetails{}, err
	}
	if details.McpServers, err = e.workstreamMcpServerIDs(ctx, repository.FullName, number); err != nil {
		return WorkstreamDetails{}, err
	}
	for _, task := range tasks {
		if task.bucket || task.kind == projectKind {
			continue
		}
		if task.state == "open" {
			details.OpenTasks++
		} else {
			details.CompletedTasks++
		}
	}
	return details, nil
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

// SetAutopilot sets the Autopilot level of the open Workstream number of repository. It changes workstreams and acts
// at once. The send of the outgoing changes writes the labels.
func (e *Engine) SetAutopilot(ctx context.Context, repositoryName string, number int64, level string) (Record, error) {
	repository, err := e.repository(repositoryName)
	if err != nil {
		return Record{}, err
	}
	copied, err := e.queries.GetCopiedWorkstream(ctx, store.GetCopiedWorkstreamParams{Repository: repository.FullName, Number: number})
	if errors.Is(err, sql.ErrNoRows) {
		return Record{}, refuse("The issue is not an open Workstream.")
	}
	if err != nil {
		return Record{}, err
	}
	e.levelMu.Lock()
	defer e.levelMu.Unlock()
	if err := e.changeLevel(ctx, repository.FullName, number, copied.Title, level, "the Owner"); err != nil {
		return Record{}, err
	}
	if err := e.applyLevel(ctx, repository.FullName, number, level); err != nil {
		return Record{}, err
	}
	return recordIn(fmt.Sprintf("You set the Autopilot level to %s.", levelNames[level]), leadChat(repository.FullName, number)), nil
}

// SetEvergreen makes the open Workstream number of repository evergreen or not evergreen. It refuses the Maintenance
// Workstream and the Skills Workstream, because Mobius manages them.
func (e *Engine) SetEvergreen(ctx context.Context, repositoryName string, number int64, on bool) (Record, error) {
	repository, err := e.repository(repositoryName)
	if err != nil {
		return Record{}, err
	}
	copied, err := e.queries.GetCopiedWorkstream(ctx, store.GetCopiedWorkstreamParams{Repository: repository.FullName, Number: number})
	if errors.Is(err, sql.ErrNoRows) {
		return Record{}, refuse("The issue is not an open Workstream.")
	}
	if err != nil {
		return Record{}, err
	}
	if copied.Maintenance {
		return Record{}, refuse("#%d is the Maintenance Workstream. Mobius manages it, so its evergreen value cannot change.", number)
	}
	if copied.Skills {
		return Record{}, refuse("#%d is the Skills Workstream. Mobius manages it, so its evergreen value cannot change.", number)
	}
	if err := e.setEvergreen(ctx, repository.FullName, number, on); err != nil {
		return Record{}, err
	}
	state := "off"
	if on {
		state = "on"
	}
	return recordIn(fmt.Sprintf("You turned Evergreen %s.", state), leadChat(repository.FullName, number)), nil
}

// The Autopilot levels. mobius:autopilot is the start part of a level, and mobius:auto-merge is the merge part.
const (
	levelOff           = "off"
	levelStart         = "start"
	levelMerge         = "merge"
	levelStartAndMerge = "start_and_merge"
)

var levelNames = map[string]string{
	levelOff:           "Off",
	levelStart:         "Start tasks",
	levelMerge:         "Merge only",
	levelStartAndMerge: "Start and merge",
}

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

// workstreamMcpServerIDs gives the ids of the servers that the Owner selected for the Workstream, in name order of the
// servers.
func (e *Engine) workstreamMcpServerIDs(ctx context.Context, repository string, workstream int64) ([]int64, error) {
	rows, err := e.queries.ListWorkstreamMcpServers(ctx, store.ListWorkstreamMcpServersParams{Repository: repository, Workstream: workstream})
	if err != nil {
		return nil, err
	}
	ids := make([]int64, 0, len(rows))
	for _, row := range rows {
		ids = append(ids, row.ID)
	}
	return ids, nil
}
