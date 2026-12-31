package engine

import (
	"context"
	"errors"
	"fmt"
	"net/http"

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

// clearBlockReason removes the reason openTodosReason, mergePausedReason or mergeRetryReason from the open ready
// for review Inbox items of the task. The Bun server program checks and clears it.
func (e *Engine) clearBlockReason(ctx context.Context, task store.Task) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/deployment-todos/clear-block-reason", map[string]any{
		"repository": task.Repository,
		"issue":      task.Issue,
	}, nil)
}

type todoActionAnswer struct {
	Status  string `json:"status"`
	Refused string `json:"refused"`
}

func todoActionError(answer todoActionAnswer) error {
	switch answer.Status {
	case "not_found":
		return ErrNoInboxItem
	case "refused":
		return refusal(answer.Refused)
	default:
		return nil
	}
}

func (e *Engine) doneTodo(ctx context.Context, id int64, note string) error {
	var answer todoActionAnswer
	if err := e.bunCall(context.WithoutCancel(ctx), http.MethodPost, "/internal/deployment-todos/done", map[string]any{"id": id, "note": note}, &answer); err != nil {
		return err
	}
	return todoActionError(answer)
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

// writeTodos writes the todos section of the task in the description of the pull request number. The Bun server program
// writes it.
func (e *Engine) writeTodos(ctx context.Context, repository string, taskID, pullRequest int64) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/deployment-todos/write", map[string]any{"task": taskID, "repository": repository, "pullRequest": pullRequest}, nil)
}

// dismissTodo closes the open optional todo of item in the Bun server program and returns its Record.
func (e *Engine) dismissTodo(ctx context.Context, item store.InboxItem) (Record, error) {
	var answer todoActionAnswer
	if err := e.bunCall(context.WithoutCancel(ctx), http.MethodPost, "/internal/deployment-todos/dismiss", map[string]any{"id": item.ID}, &answer); err != nil {
		return Record{}, err
	}
	if err := todoActionError(answer); err != nil {
		return Record{}, err
	}
	name, links := e.itemObject(ctx, item)
	return recordIn(fmt.Sprintf("You dismissed the todo \"%s\" of %s.", item.Title, name), inboxChat(item)).withLinks(links...), nil
}

type closeTodoInput struct {
	Todo   int64  `json:"todo"`
	Action string `json:"action"`
	Note   string `json:"note"`
}

// closeTodoTool closes the open todo of the Workstream of the Lead as the Owner does, with the note of the Lead. The
// Bun server program runs it.
func (e *Engine) closeTodoTool(ctx context.Context, c caller, _ github.Repository, input closeTodoInput) (string, error) {
	var answer struct {
		Text    string `json:"text"`
		Refused string `json:"refused"`
	}
	err := e.bunCall(context.WithoutCancel(ctx), http.MethodPost, "/internal/deployment-todos/close-tool", map[string]any{
		"repository": c.repository,
		"workstream": c.workstream,
		"todo":       input.Todo,
		"action":     input.Action,
		"note":       input.Note,
	}, &answer)
	if err != nil {
		return "", err
	}
	if answer.Refused != "" {
		return "", refusal(answer.Refused)
	}
	return answer.Text, nil
}
