package engine

import (
	"context"
	"database/sql"
	_ "embed"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strings"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

//go:embed prompts/operator.md
var operatorPrompt string

type operatorInput struct {
	Text          string `json:"text"`
	RecurringTask int64  `json:"recurring_task,omitempty"`
}

type operatorCaller struct {
	Organization string `json:"organization"`
	Repository   string `json:"repository"`
	Workstream   int64  `json:"workstream"`
	Parent       int64  `json:"parent"`
}

// startOperator starts an Operator with the text of the Lead. The report goes to the Lead chat as an Operator message.
// It gives the id of the Operator.
func (e *Engine) startOperator(ctx context.Context, c caller, _ github.Repository, input operatorInput) (string, error) {
	if empty(input.Text) {
		return "", refuse("text must not be empty.")
	}
	if input.RecurringTask != 0 {
		_, err := e.queries.GetRecurringTask(ctx, store.GetRecurringTaskParams{ID: input.RecurringTask, Repository: c.repository, Workstream: c.workstream})
		if errors.Is(err, sql.ErrNoRows) {
			return "", refuse("The Workstream has no recurring task %d.", input.RecurringTask)
		}
		if err != nil {
			return "", err
		}
	}
	if err := e.refuseInDrain(ctx, c, "start_operator", "Operator", input); err != nil {
		return "", err
	}
	directory := ""
	if input.RecurringTask != 0 {
		text, err := e.recurringDirText(ctx, input.RecurringTask)
		if err != nil {
			return "", err
		}
		directory = "# Directory of the recurring task\n\n" + text + "\n\n"
	}
	var started struct {
		Refused bool  `json:"refused"`
		ID      int64 `json:"id"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/operators/start", map[string]any{
		"caller":    operatorCaller{Organization: c.organization, Repository: c.repository, Workstream: c.workstream, Parent: c.session},
		"text":      input.Text,
		"directory": directory,
		"settings":  e.bunSettings(OperatorRole, "work"),
	}, &started)
	if err != nil {
		return "", err
	}
	if started.Refused {
		return "", refuse("Mobius restarts for an upgrade.")
	}
	return fmt.Sprintf("Started the Operator %d. The report arrives later as an Operator message.", started.ID), nil
}

// stopOperators stops each Operator of the Workstream with no report.
func (e *Engine) stopOperators(ctx context.Context, repository string, workstream int64) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/operators/stop-workstream", map[string]any{
		"repository": repository, "workstream": workstream,
	}, nil)
}

// messageOperator gives the text as new details to the open Operator id of the Workstream of c. It tells if the Operator
// was open.
func (e *Engine) messageOperator(ctx context.Context, c caller, id int64, text string) (bool, error) {
	var answer struct {
		Found bool `json:"found"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/operators/message", map[string]any{
		"repository": c.repository, "workstream": c.workstream, "id": id, "text": text,
	}, &answer)
	return answer.Found, err
}

// PrepareOperator makes the directory of the Operator session, and gives its prompt with the Brief, its memory file, the
// directory of the recurring task and the text, and the images of the attachments.
func (e *Engine) PrepareOperator(ctx context.Context, session int64, directory, text string) (string, []Image, error) {
	a := e.liveAgent(session)
	if a == nil {
		return "", nil, refuse("The session %d is not open.", session)
	}
	if err := os.MkdirAll(a.dir, 0o750); err != nil {
		return "", nil, err
	}
	row, err := e.brief(ctx, a.spec.Repository, a.spec.Workstream)
	if err != nil {
		return "", nil, err
	}
	files := assetFiles{}
	if err := e.downloadBriefText(ctx, a.spec.Repository, a.spec.Workstream, row.Body, files); err != nil {
		return "", nil, err
	}
	if err := e.findLeadAssets(a.spec.Repository, text, files); err != nil {
		return "", nil, err
	}
	memory, err := readMemory(a.dir)
	if err != nil {
		return "", nil, err
	}
	memorySection := ""
	if memory = strings.TrimSpace(memory); memory != "" {
		memorySection = "# MEMORY.md\n\n" + memory + "\n\n"
	}
	prompt, attachments := files.mark(fmt.Sprintf("%s\n# Brief\n\n%s\n\n%s%s# Text\n\n%s", operatorPrompt, row.Body, memorySection, directory, text))
	images, err := assetImages(attachments)
	return prompt, images, err
}

// DeliverOperatorReport gives the text to the Lead chat of the Workstream as an Operator message.
func (e *Engine) DeliverOperatorReport(ctx context.Context, repository string, workstream int64, text string) error {
	return e.postChat(ctx, leadChat(repository, workstream), operatorAuthor, "", text, nil, nil, nil, false, 0)
}
