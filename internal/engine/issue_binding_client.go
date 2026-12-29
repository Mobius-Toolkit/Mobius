package engine

import (
	"context"
	"net/http"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
)

type bindingAnswer struct {
	Refused string `json:"refused"`
}

func (a bindingAnswer) err() error {
	if a.Refused == "" {
		return nil
	}
	return refuse("%s", a.Refused)
}

// NextBinding gives the binding that the next session of role gets for the task issue or the Workstream issue, and its
// level. For a Workstream issue, the Implementer binding is the one of a task with no setting of its own. role is
// implementer, lead or operator.
func (e *Engine) NextBinding(ctx context.Context, role, repository string, issue int64) (config.RoleBinding, string, error) {
	var answer struct {
		bindingAnswer
		Harness string `json:"harness"`
		Model   string `json:"model"`
		Effort  string `json:"effort"`
		Level   string `json:"level"`
	}
	request := map[string]any{"role": role, "repository": repository, "issue": issue}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/issue-bindings/next", request, &answer); err != nil {
		return config.RoleBinding{}, "", err
	}
	if err := answer.err(); err != nil {
		return config.RoleBinding{}, "", err
	}
	return config.RoleBinding{Harness: config.Harness(answer.Harness), Model: answer.Model, Effort: answer.Effort}, answer.Level, nil
}

// SetIssueBinding sets the Harness, the model and the effort of role for the task issue or the Workstream issue. role
// is implementer, lead or operator, and only a Workstream issue has a lead or operator setting. The next session uses
// it, and a session that runs keeps its binding. It refuses a binding that the Roles page would refuse, and a binding
// whose access check fails.
func (e *Engine) SetIssueBinding(ctx context.Context, role, repository string, issue int64, harness config.Harness, model, effort string) error {
	var answer bindingAnswer
	request := map[string]any{"role": role, "repository": repository, "issue": issue, "harness": string(harness), "model": model, "effort": effort}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/issue-bindings/set", request, &answer); err != nil {
		return err
	}
	return answer.err()
}

// ClearIssueBinding removes the setting of role for the task issue or the Workstream issue. The next session uses the
// next level again.
func (e *Engine) ClearIssueBinding(ctx context.Context, role, repository string, issue int64) error {
	var answer bindingAnswer
	request := map[string]any{"role": role, "repository": repository, "issue": issue}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/issue-bindings/clear", request, &answer); err != nil {
		return err
	}
	return answer.err()
}

// NextSetting is the binding of the next session of a Role in a Workstream.
type NextSetting struct {
	Harness string
	Model   string
	Effort  string
	// Own is true when the Workstream has its own setting, and false when the binding comes from the Role.
	Own bool
}

func (e *Engine) nextSetting(ctx context.Context, role, repository string, workstream int64) (NextSetting, error) {
	binding, level, err := e.NextBinding(ctx, role, repository, workstream)
	if err != nil {
		return NextSetting{}, err
	}
	return NextSetting{Harness: string(binding.Harness), Model: binding.Model, Effort: binding.Effort, Own: level == LevelWorkstream}, nil
}
