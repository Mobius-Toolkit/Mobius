package engine

import (
	"context"
	"database/sql"
	"log"
	"net/http"

	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// stepRow is the request of the step route of the Bun server program. A Task of 0 means no task, and an empty Effort or
// Result means none.
type stepRow struct {
	Kind         string `json:"kind"`
	Session      int64  `json:"session"`
	Task         int64  `json:"task"`
	Issue        *int64 `json:"issue"`
	Workstream   int64  `json:"workstream"`
	Organization string `json:"organization"`
	Repository   string `json:"repository"`
	Role         string `json:"role"`
	Harness      string `json:"harness"`
	Model        string `json:"model"`
	Effort       string `json:"effort"`
	StartedAt    string `json:"startedAt"`
	EndedAt      string `json:"endedAt"`
	Attempt      *int64 `json:"attempt"`
	Result       string `json:"result"`
}

func nullable(value sql.NullInt64) *int64 {
	if !value.Valid {
		return nil
	}
	return &value.Int64
}

func (e *Engine) addStepRow(ctx context.Context, row stepRow) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/steps", row, nil)
}

// stepGroup holds the values of the session for its step rows. They are the values of the session.
type stepGroup struct {
	Task         int64  `json:"task"`
	Issue        *int64 `json:"issue"`
	Workstream   int64  `json:"workstream"`
	Organization string `json:"organization"`
	Repository   string `json:"repository"`
	Role         string `json:"role"`
	Harness      string `json:"harness"`
	Model        string `json:"model"`
	Effort       string `json:"effort"`
}

func (a *Agent) stepGroup() stepGroup {
	spec := a.spec
	binding := a.binding
	return stepGroup{
		Task:         spec.Task,
		Issue:        nullable(spec.Issue),
		Workstream:   spec.Workstream,
		Organization: spec.Organization,
		Repository:   spec.Repository,
		Role:         spec.Role,
		Harness:      string(binding.Harness),
		Model:        binding.Model,
		Effort:       binding.Effort,
	}
}

// addStep adds the step row of the session of a. The group values are the values of the session.
func (a *Agent) addStep(ctx context.Context, kind, startedAt, endedAt string, attempt sql.NullInt64, result string) error {
	group := a.stepGroup()
	return a.engine.addStepRow(ctx, stepRow{
		Kind:         kind,
		Session:      a.id,
		Task:         group.Task,
		Issue:        group.Issue,
		Workstream:   group.Workstream,
		Organization: group.Organization,
		Repository:   group.Repository,
		Role:         group.Role,
		Harness:      group.Harness,
		Model:        group.Model,
		Effort:       group.Effort,
		StartedAt:    startedAt,
		EndedAt:      endedAt,
		Attempt:      nullable(attempt),
		Result:       result,
	})
}

// endStep adds the row of a wait or a step of a that began at startedAt and ends now. Its result is empty after
// success, stopped when the context of the session ended, and fail in each other case. The row is written after the
// end of the context.
func (a *Agent) endStep(ctx context.Context, kind, startedAt string, stepErr error) {
	result := ""
	switch {
	case stepErr == nil:
	case ctx.Err() != nil:
		result = "stopped"
	default:
		result = "fail"
	}
	if err := a.addStep(context.WithoutCancel(ctx), kind, startedAt, now(), sql.NullInt64{}, result); err != nil {
		log.Printf("add the %s step of the session %d: %v", kind, a.id, err)
	}
}

// addCIStep adds the ci row of the wait of the task for the CI. It starts when the task entered checks and ends now.
// The group values are the values of session, the Implementer session of the work that the CI tested.
func (e *Engine) addCIStep(ctx context.Context, task store.Task, session store.Session, result string) {
	err := e.addStepRow(ctx, stepRow{
		Kind:         "ci",
		Session:      session.ID,
		Task:         task.ID,
		Issue:        &task.Issue,
		Workstream:   task.Workstream,
		Organization: owner(task.Repository),
		Repository:   task.Repository,
		Role:         session.Role,
		Harness:      session.Harness,
		Model:        session.Model,
		Effort:       session.Effort.String,
		StartedAt:    task.StateAt,
		EndedAt:      now(),
		Result:       result,
	})
	if err != nil {
		log.Printf("add the CI wait of the task %d: %v", task.ID, err)
	}
}
