package engine

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"net/http"
	"slices"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

const openTodosReason = "Mobius merges after you close the open todos."

// addDeploymentTodos adds the Inbox todo items and the deployment_todos rows for the stored deployment needs of the
// task. It gives the names of the new and the opened again todos. The Bun server program adds them.
func (e *Engine) addDeploymentTodos(ctx context.Context, task store.Task, pullRequest int64) ([]string, error) {
	var answer struct {
		Names  []string `json:"names"`
		Failed string   `json:"failed"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/deployment-todos/add", map[string]any{"task": task.ID, "pullRequest": pullRequest}, &answer)
	if err == nil && answer.Failed != "" {
		err = errors.New(answer.Failed)
	}
	return answer.Names, err
}

// blockedByTodos tells if a deployment need of the task blocks the merge. The Bun server program reads the todos.
func (e *Engine) blockedByTodos(ctx context.Context, task store.Task) (bool, error) {
	var answer struct {
		Items []int64 `json:"items"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/deployment-todos/blocking", map[string]any{"task": task.ID}, &answer)
	return len(answer.Items) > 0, err
}

// BlockingTodos gives the IDs of the todo Inbox items that block the merge of the pull request of the ready for review
// Inbox item, oldest first.
func (e *Engine) BlockingTodos(ctx context.Context, item store.InboxItem) ([]int64, error) {
	var answer struct {
		Items []int64 `json:"items"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/deployment-todos/blocking-of-item", map[string]any{
		"kind": item.Kind, "dismissed": item.DismissedAt.Valid, "repository": item.Repository, "issue": item.Issue, "pullRequest": item.PullRequest,
	}, &answer)
	return answer.Items, err
}

// publishReadyItems sends each open ready for review Inbox item of the task to the listeners again, because the
// blocking todos of the task changed.
func (e *Engine) publishReadyItems(ctx context.Context, task store.Task) error {
	items, err := e.openReadyItems(ctx, task)
	for _, item := range items {
		e.publish(Change{Inbox: &item})
	}
	return err
}

// clearBlockReason removes the reason openTodosReason, mergePausedReason or mergeRetryReason from the open ready
// for review Inbox items of the task.
func (e *Engine) clearBlockReason(ctx context.Context, task store.Task) error {
	items, err := e.openReadyItems(ctx, task)
	if err != nil {
		return err
	}
	if !slices.ContainsFunc(items, func(item store.InboxItem) bool {
		return item.MergeRefusal == openTodosReason || item.MergeRefusal == mergePausedReason || item.MergeRefusal == mergeRetryReason
	}) {
		return nil
	}
	return e.refuseMergeItem(ctx, task, "")
}

// DoneInboxItem stores the note and the time on the todo of the open todo Inbox item id, and dismisses the item. It
// gives the changed item. Before it dismisses the item, it runs closeTodoStep and sends the open ready for review Inbox
// items of the task to the listeners again. Thus the Owner can mark the todo as done
// again after an error. For an open owner action item it runs doneOwnerAction: the next step of the action starts.
// It returns a refusal when the item is not an open todo or an open owner action item. A note goes to the chat of the
// item as a message of the Owner that the agent gets. Attachments with no note go there as in addInboxOwnerNote.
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
	todo, err := e.queries.GetDeploymentTodoOfItem(ctx, id)
	if err != nil {
		return store.InboxItem{}, Record{}, err
	}
	ctx = context.WithoutCancel(ctx)
	if err := e.queries.SetDeploymentTodoDone(ctx, store.SetDeploymentTodoDoneParams{Note: note, DoneAt: sql.NullString{String: now(), Valid: true}, ID: todo.ID}); err != nil {
		return store.InboxItem{}, Record{}, err
	}
	if err := e.finishTodo(ctx, item, todo); err != nil {
		return store.InboxItem{}, Record{}, err
	}
	e.addTodosClosedEvent(ctx, item)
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

// TodoMarks tells if the todo is mandatory and if it is an after-merge todo. The Bun server program reads the need list
// of the task.
func (e *Engine) TodoMarks(ctx context.Context, todo store.DeploymentTodo) (mandatory, afterMerge bool, err error) {
	marks, err := e.todoMarks(ctx, todo)
	return marks.Mandatory, marks.AfterMerge, err
}

type todoMarksAnswer struct {
	Mandatory  bool   `json:"mandatory"`
	AfterMerge bool   `json:"afterMerge"`
	Text       string `json:"text"`
}

func (e *Engine) todoMarks(ctx context.Context, todo store.DeploymentTodo) (todoMarksAnswer, error) {
	var answer todoMarksAnswer
	err := e.bunCall(ctx, http.MethodPost, "/internal/deployment-todos/marks", map[string]any{
		"task": todo.Task, "kind": todo.Kind, "name": todo.Name, "mandatory": todo.Mandatory, "afterMerge": todo.AfterMerge,
	}, &answer)
	return answer, err
}

// openTodosSection gives the section "# Open todos" of the Lead prompt. The Bun server program writes it.
func (e *Engine) openTodosSection(ctx context.Context, workstreamRepository string, workstream int64) (string, error) {
	var answer struct {
		Section string `json:"section"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/deployment-todos/open-section", map[string]any{"workstreamRepository": workstreamRepository, "workstream": workstream}, &answer)
	return answer.Section, err
}

// addTodosClosedEvent adds the Lead event todos_closed to the Workstream of the closed todo Inbox item, when the
// Workstream has no open todo, is not evergreen, and has all its tasks closed or a report of the Lead that it is finished.
// The todo is already closed, so the Owner cannot repeat the action: a failure only logs the error.
func (e *Engine) addTodosClosedEvent(ctx context.Context, item store.InboxItem) {
	if err := e.tryAddTodosClosedEvent(ctx, item); err != nil {
		log.Printf("todos_closed event of %s#%d failed: %v", item.WorkstreamRepository, item.Workstream, err)
	}
}

func (e *Engine) tryAddTodosClosedEvent(ctx context.Context, item store.InboxItem) error {
	items, err := e.queries.ListOpenTodoItems(ctx, store.ListOpenTodoItemsParams{WorkstreamRepository: item.WorkstreamRepository, Workstream: item.Workstream})
	if err != nil || len(items) > 0 {
		return err
	}
	workstreams, err := e.queries.ListCopiedWorkstreams(ctx)
	if err != nil {
		return err
	}
	i := slices.IndexFunc(workstreams, func(w store.ListCopiedWorkstreamsRow) bool {
		return w.Repository == item.WorkstreamRepository && w.Number == item.Workstream
	})
	if i < 0 || workstreams[i].Evergreen || !workstreams[i].AllTasksClosed && !workstreams[i].ReportedFinished {
		return nil
	}
	return e.addLeadEvent(ctx, item.WorkstreamRepository, item.Workstream, "", sql.NullInt64{}, "todos_closed", "The Owner closed the last open todo of the Workstream. All tasks of the Workstream are closed.")
}

// writeTodos writes the todos section of the task in the description of the pull request number. The Bun server program
// writes it.
func (e *Engine) writeTodos(ctx context.Context, repository string, taskID, pullRequest int64) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/deployment-todos/write", map[string]any{"task": taskID, "repository": repository, "pullRequest": pullRequest}, nil)
}

// writeTodosOfItem writes the todos section of the task of todo in the pull request of the Inbox item.
func (e *Engine) writeTodosOfItem(ctx context.Context, item store.InboxItem, todo store.DeploymentTodo) error {
	return e.writeTodos(ctx, item.Repository, todo.Task, item.PullRequest)
}

// dismissTodo stores the time on the todo of the open todo Inbox item, runs closeTodoStep, sends the open ready for
// review Inbox items of the task to the listeners again, and dismisses the item. It
// returns a refusal when the item is not open or the todo is mandatory.
func (e *Engine) dismissTodo(ctx context.Context, item store.InboxItem) (Record, error) {
	if item.DismissedAt.Valid {
		return Record{}, refuse("This item is not an open todo.")
	}
	todo, err := e.queries.GetDeploymentTodoOfItem(ctx, item.ID)
	if err != nil {
		return Record{}, err
	}
	mandatory, _, err := e.TodoMarks(ctx, todo)
	if err != nil {
		return Record{}, err
	}
	if mandatory {
		return Record{}, refuse("A mandatory todo cannot be dismissed. Mark it as done.")
	}
	ctx = context.WithoutCancel(ctx)
	if err := e.queries.SetDeploymentTodoDismissed(ctx, store.SetDeploymentTodoDismissedParams{DismissedAt: sql.NullString{String: now(), Valid: true}, ID: todo.ID}); err != nil {
		return Record{}, err
	}
	if err := e.finishTodo(ctx, item, todo); err != nil {
		return Record{}, err
	}
	e.addTodosClosedEvent(ctx, item)
	name, links := e.itemObject(ctx, item)
	return recordIn(fmt.Sprintf("You dismissed the todo \"%s\" of %s.", item.Title, name), inboxChat(item)).withLinks(links...), nil
}

// finishTodo acts after the store of the close of the todo: it writes the todos section, runs closeTodoStep, sends the
// open ready for review Inbox items of the task to the listeners again, and dismisses the item.
func (e *Engine) finishTodo(ctx context.Context, item store.InboxItem, todo store.DeploymentTodo) error {
	if err := e.writeTodosOfItem(ctx, item, todo); err != nil {
		return err
	}
	if err := e.closeTodoStep(ctx, item, todo); err != nil {
		return err
	}
	if err := e.publishReadyItemsOfTodo(ctx, item); err != nil {
		return err
	}
	return e.Dismiss(ctx, item.ID)
}

type closeTodoInput struct {
	Todo   int64  `json:"todo"`
	Action string `json:"action"`
	Note   string `json:"note"`
}

// closeTodoTool closes the open todo of the Workstream of the Lead as the Owner does, with the note of the Lead. It adds
// no todos_closed event, because the Lead closed the todo. It adds a Record to the chat of the Inbox item.
func (e *Engine) closeTodoTool(ctx context.Context, c caller, _ github.Repository, input closeTodoInput) (string, error) {
	if input.Action != "done" && input.Action != "dismiss" {
		return "", refuse("action must be done or dismiss.")
	}
	if empty(input.Note) {
		return "", refuse("note must not be empty.")
	}
	todo, err := e.queries.GetDeploymentTodo(ctx, input.Todo)
	if errors.Is(err, sql.ErrNoRows) {
		return "", refuse("No todo has the ID %d.", input.Todo)
	}
	if err != nil {
		return "", err
	}
	item, err := e.queries.GetInboxItem(ctx, todo.InboxItem)
	if err != nil {
		return "", err
	}
	if item.WorkstreamRepository != c.repository || item.Workstream != c.workstream {
		return "", refuse("The todo %d is not a todo of this Workstream.", input.Todo)
	}
	if item.DismissedAt.Valid {
		return "", refuse("The todo %d is closed.", input.Todo)
	}
	mandatory, _, err := e.TodoMarks(ctx, todo)
	if err != nil {
		return "", err
	}
	if input.Action == "dismiss" && mandatory {
		return "", refuse("A mandatory todo cannot be dismissed. Mark it as done.")
	}
	ctx = context.WithoutCancel(ctx)
	closedAt := sql.NullString{String: now(), Valid: true}
	name, links := e.itemObject(ctx, item)
	var text string
	if input.Action == "done" {
		err = e.queries.SetDeploymentTodoDone(ctx, store.SetDeploymentTodoDoneParams{Note: input.Note, DoneAt: closedAt, ID: todo.ID})
		text = fmt.Sprintf("The Lead marked the todo \"%s\" of %s as done: %s", item.Title, name, input.Note)
	} else {
		err = e.queries.SetDeploymentTodoDismissed(ctx, store.SetDeploymentTodoDismissedParams{Note: input.Note, DismissedAt: closedAt, ID: todo.ID})
		text = fmt.Sprintf("The Lead dismissed the todo \"%s\" of %s: %s", item.Title, name, input.Note)
	}
	if err != nil {
		return "", err
	}
	if err := e.finishTodo(ctx, item, todo); err != nil {
		return "", err
	}
	e.AddRecord(ctx, recordIn(text, inboxChat(item)).withLinks(links...))
	open, err := e.queries.ListOpenTodoItems(ctx, store.ListOpenTodoItemsParams{WorkstreamRepository: c.repository, Workstream: c.workstream})
	if err != nil {
		return "", err
	}
	result := fmt.Sprintf("Closed the todo %d.", todo.ID)
	if len(open) == 0 {
		result += " No todo of the Workstream is open."
	}
	return result, nil
}

// publishReadyItemsOfTodo runs publishReadyItems for the live task of the issue of the todo Inbox item. It does nothing
// when the issue has no live task.
func (e *Engine) publishReadyItemsOfTodo(ctx context.Context, item store.InboxItem) error {
	task, err := e.queries.GetLiveTask(ctx, store.GetLiveTaskParams{Repository: item.Repository, Issue: item.Issue})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	return e.publishReadyItems(ctx, task)
}

// closeTodoStep acts after a todo closed. It acts only when the live task is the task of the todo, the task is in
// ready_for_review, the todo has a need in the current list that is not an after-merge need, and no todo of the task
// blocks. Then, for an open pull request, it makes a draft ready for review and clears the block reason of the Inbox
// items. A task with an approval gets merging items, because the poll merges it. Else, with a merge level of the
// Workstream, it gives the task to approveWaitingTask.
func (e *Engine) closeTodoStep(ctx context.Context, item store.InboxItem, todo store.DeploymentTodo) error {
	task, err := e.queries.GetLiveTask(ctx, store.GetLiveTaskParams{Repository: item.Repository, Issue: item.Issue})
	if errors.Is(err, sql.ErrNoRows) || err == nil && (task.ID != todo.Task || task.State != "ready_for_review" || !task.PullRequest.Valid) {
		return nil
	}
	if err != nil {
		return err
	}
	needs, err := e.queries.ListDeploymentNeeds(ctx, task.ID)
	if err != nil {
		return err
	}
	if !slices.ContainsFunc(needs, func(need store.DeploymentNeed) bool {
		return need.AfterMerge == 0 && need.Kind == todo.Kind && need.Name == todo.Name
	}) {
		return nil
	}
	blocked, err := e.blockedByTodos(ctx, task)
	if err != nil || blocked {
		return err
	}
	repository, err := e.repository(task.Repository)
	if err != nil {
		return err
	}
	pullRequest, err := repository.PullRequest(ctx, task.PullRequest.Int64)
	if err != nil || pullRequest.GetState() != "open" {
		return err
	}
	if pullRequest.GetDraft() {
		if err := repository.MarkReadyForReview(ctx, pullRequest.GetNodeID()); err != nil {
			return err
		}
	}
	if err := e.clearBlockReason(ctx, task); err != nil {
		return err
	}
	if awaitsMerge(task) {
		e.mergeMu.Lock()
		defer e.mergeMu.Unlock()
		return e.setMergeItems(ctx, task, 1, "")
	}
	level, err := e.workstreamLevel(ctx, task.WorkstreamRepository, task.Workstream)
	if err != nil || !mergesPullRequests(level) {
		return err
	}
	return e.approveWaitingTask(ctx, task)
}
