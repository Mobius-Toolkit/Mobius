package engine

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"time"
)

const recurringChangeKind = "recurring_change"

// ErrNoRecurringTask is the error of a recurring task id that is not a task of the Workstream.
var ErrNoRecurringTask = errors.New("the Workstream has no such recurring task")

// ErrRecurringEventPending is the error of a run now of a recurring task whose earlier event is not delivered yet.
var ErrRecurringEventPending = errors.New("the earlier event of the recurring task is not delivered yet")

// ErrNoRecurringWorkstream is the error of a Workstream that is not an open Workstream of the local copy.
var ErrNoRecurringWorkstream = errors.New("the Workstream is not an open Workstream")

// ErrEmptyRecurringText is the error of a recurring task with no text.
var ErrEmptyRecurringText = errors.New("the text of the recurring task is empty")

// CronError is the error of a wrong cron expression.
type CronError struct {
	Cron string
	Err  error
}

func (c *CronError) Error() string {
	return fmt.Sprintf("the cron expression %q is wrong: %v", c.Cron, c.Err)
}

func (c *CronError) Unwrap() error { return c.Err }

// RecurringTask is a recurring task of a Workstream. Project is the number of its Project, or 0 for a task with no
// Project. Next is the zero time for a paused task. Runs are the newest first.
type RecurringTask struct {
	ID           int64
	Cron         string
	Text         string
	Project      int64
	ProjectTitle string
	Paused       bool
	Next         time.Time
	Runs         []RecurringTaskRun
}

// RecurringTaskRun is a time of a recurring task that gave an event or was skipped.
type RecurringTaskRun struct {
	Time   time.Time
	Result string
	Reason string
}

// recurringReply is the start of each answer of the Bun server program: the kind of a refusal, or an empty kind.
type recurringReply struct {
	Failure string `json:"failure"`
	Message string `json:"message"`
}

func (r recurringReply) err(expression string) error {
	switch r.Failure {
	case "no_task":
		return ErrNoRecurringTask
	case "pending":
		return ErrRecurringEventPending
	case "no_workstream":
		return ErrNoRecurringWorkstream
	case "empty_text":
		return ErrEmptyRecurringText
	case "cron":
		return &CronError{Cron: expression, Err: errors.New(r.Message)}
	}
	return nil
}

type recurringTaskJSON struct {
	ID           int64      `json:"id"`
	Cron         string     `json:"cron"`
	Text         string     `json:"text"`
	Project      int64      `json:"project"`
	ProjectTitle string     `json:"projectTitle"`
	Paused       bool       `json:"paused"`
	Next         *time.Time `json:"next"`
	Runs         []struct {
		Time   time.Time `json:"time"`
		Result string    `json:"result"`
		Reason string    `json:"reason"`
	} `json:"runs"`
}

func (t recurringTaskJSON) task() RecurringTask {
	task := RecurringTask{ID: t.ID, Cron: t.Cron, Text: t.Text, Project: t.Project, ProjectTitle: t.ProjectTitle, Paused: t.Paused}
	if t.Next != nil {
		task.Next = t.Next.In(time.Local)
	}
	for _, run := range t.Runs {
		task.Runs = append(task.Runs, RecurringTaskRun{Time: run.Time, Result: run.Result, Reason: run.Reason})
	}
	return task
}

type recurringRecordJSON struct {
	Repository string     `json:"repository"`
	Workstream int64      `json:"workstream"`
	Text       string     `json:"text"`
	Links      []ChatLink `json:"links"`
}

func (r *recurringRecordJSON) record() Record {
	if r == nil {
		return Record{}
	}
	return recordIn(r.Text, leadChat(r.Repository, r.Workstream)).withLinks(r.Links...)
}

func (e *Engine) recurringCall(ctx context.Context, path string, request, answer any) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/recurring/"+path, request, answer)
}

// NextTimes gives the next n times of the cron expression after the engine time.
func (e *Engine) NextTimes(expression string, n int) ([]time.Time, error) {
	var answer struct {
		recurringReply
		Times []time.Time `json:"times"`
	}
	if err := e.recurringCall(context.Background(), "next-times", map[string]any{"expression": expression, "n": n}, &answer); err != nil {
		return nil, err
	}
	if err := answer.err(expression); err != nil {
		return nil, err
	}
	times := make([]time.Time, len(answer.Times))
	for i, t := range answer.Times {
		times[i] = t.In(time.Local)
	}
	return times, nil
}

// RecurringTasks gives the recurring tasks of the Workstream in id order.
func (e *Engine) RecurringTasks(ctx context.Context, repository string, workstream int64) ([]RecurringTask, error) {
	var answer struct {
		recurringReply
		Tasks []recurringTaskJSON `json:"tasks"`
	}
	if err := e.recurringCall(ctx, "list", map[string]any{"repository": repository, "workstream": workstream}, &answer); err != nil {
		return nil, err
	}
	if err := answer.err(""); err != nil {
		return nil, err
	}
	tasks := make([]RecurringTask, 0, len(answer.Tasks))
	for _, task := range answer.Tasks {
		tasks = append(tasks, task.task())
	}
	return tasks, nil
}

// checkRecurringTask refuses a wrong cron expression and an empty text.
func (e *Engine) checkRecurringTask(expression, text string) error {
	var answer recurringReply
	if err := e.recurringCall(context.Background(), "check", map[string]any{"cron": expression, "text": text}, &answer); err != nil {
		return err
	}
	return answer.err(expression)
}

type recurringTaskAnswer struct {
	recurringReply
	Task *recurringTaskJSON `json:"task"`
}

func (a recurringTaskAnswer) result(expression string) (RecurringTask, error) {
	if err := a.err(expression); err != nil {
		return RecurringTask{}, err
	}
	return a.Task.task(), nil
}

// AddRecurringTask adds a recurring task to an open Workstream of the local copy. Its first time is the first cron
// time after now. A project of 0 gives a task with no Project.
func (e *Engine) AddRecurringTask(ctx context.Context, repository string, workstream int64, expression, text string, project int64) (RecurringTask, error) {
	var answer recurringTaskAnswer
	err := e.recurringCall(ctx, "add", map[string]any{"repository": repository, "workstream": workstream, "cron": expression, "text": text, "project": project}, &answer)
	if err != nil {
		return RecurringTask{}, err
	}
	return answer.result(expression)
}

// UpdateRecurringTask changes the cron expression, the text and the Project of a recurring task. A project of 0 gives
// a task with no Project. A new cron expression gives no event for a time before the change.
func (e *Engine) UpdateRecurringTask(ctx context.Context, repository string, workstream, id int64, expression, text string, project int64) (RecurringTask, error) {
	var answer recurringTaskAnswer
	err := e.recurringCall(ctx, "update", map[string]any{"repository": repository, "workstream": workstream, "id": id, "cron": expression, "text": text, "project": project}, &answer)
	if err != nil {
		return RecurringTask{}, err
	}
	return answer.result(expression)
}

// DeleteRecurringTask deletes a recurring task, its history and its directory.
func (e *Engine) DeleteRecurringTask(ctx context.Context, repository string, workstream, id int64) error {
	var answer recurringReply
	if err := e.recurringCall(ctx, "remove", map[string]any{"repository": repository, "workstream": workstream, "id": id}, &answer); err != nil {
		return err
	}
	return answer.err("")
}

// OwnerSetRecurringTaskPaused pauses or resumes a recurring task for the Owner. A task that already has the state
// changes nothing and gives no Lead event and no Record chat. Else the Lead gets the quiet event recurring_change.
func (e *Engine) OwnerSetRecurringTaskPaused(ctx context.Context, repository string, workstream, id int64, paused bool) (RecurringTask, Record, error) {
	var answer struct {
		recurringTaskAnswer
		Record *recurringRecordJSON `json:"record"`
	}
	err := e.recurringCall(ctx, "owner-set-paused", map[string]any{"repository": repository, "workstream": workstream, "id": id, "paused": paused}, &answer)
	if err != nil {
		return RecurringTask{}, Record{}, err
	}
	task, err := answer.result("")
	return task, answer.Record.record(), err
}

// OwnerDeleteRecurringTask is DeleteRecurringTask for the Owner. The Lead gets the quiet event recurring_change.
func (e *Engine) OwnerDeleteRecurringTask(ctx context.Context, repository string, workstream, id int64) (Record, error) {
	var answer struct {
		recurringReply
		Record *recurringRecordJSON `json:"record"`
	}
	if err := e.recurringCall(ctx, "owner-remove", map[string]any{"repository": repository, "workstream": workstream, "id": id}, &answer); err != nil {
		return Record{}, err
	}
	if err := answer.err(""); err != nil {
		return Record{}, err
	}
	return answer.Record.record(), nil
}

// OwnerRunRecurringTask gives the Lead the event of a recurring task now, also for a paused task. The next scheduled
// time and the pause do not change. It returns ErrRecurringEventPending, and adds no event and no history row, when
// the earlier event of the task is not delivered yet.
func (e *Engine) OwnerRunRecurringTask(ctx context.Context, repository string, workstream, id int64) (RecurringTask, Record, error) {
	var answer struct {
		recurringTaskAnswer
		Record *recurringRecordJSON `json:"record"`
	}
	if err := e.recurringCall(ctx, "owner-run", map[string]any{"repository": repository, "workstream": workstream, "id": id}, &answer); err != nil {
		return RecurringTask{}, Record{}, err
	}
	task, err := answer.result("")
	return task, answer.Record.record(), err
}

// recurringDirText makes the directory of the recurring task and gives the text with its path and the rules.
func (e *Engine) recurringDirText(ctx context.Context, id int64) (string, error) {
	var answer struct {
		Text string `json:"text"`
	}
	if err := e.recurringCall(ctx, "directory", map[string]any{"id": id}, &answer); err != nil {
		return "", err
	}
	return answer.Text, nil
}

// runRecurringTasks asks the Bun server program to give each recurring task that is due one Lead event.
func (e *Engine) runRecurringTasks(ctx context.Context) {
	if err := e.recurringCall(ctx, "run", nil, nil); err != nil {
		log.Printf("run the recurring tasks: %v", err)
	}
}
