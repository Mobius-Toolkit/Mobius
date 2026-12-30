package engine

import (
	"context"
	"database/sql"
	"errors"
	"net/http"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// The levels of a session binding, from the lowest to the highest.
const (
	LevelTask       = "task"
	LevelWorkstream = "workstream"
	LevelRole       = "role"
)

// issueBindingRole gives the name of the Role in the issue_bindings table for the session Role role, or "" when the
// sessions of role have no setting for an issue.
func issueBindingRole(role string) string {
	switch role {
	case ImplementerRole:
		return "implementer"
	case LeadRole:
		return "lead"
	case OperatorRole:
		return "operator"
	}
	return ""
}

type sessionBindingAnswer struct {
	bindingAnswer
	Harness string `json:"harness"`
	Model   string `json:"model"`
	Effort  string `json:"effort"`
	Context int    `json:"context"`
	Max     int    `json:"max"`
	Level   string `json:"level"`
	Next    struct {
		Harness string `json:"harness"`
		Model   string `json:"model"`
		Effort  string `json:"effort"`
		Context int    `json:"context"`
		Max     int    `json:"max"`
	} `json:"next"`
}

// askSessionBinding asks the Bun server program for the binding of the session of spec. With a setting, the answer also
// has the Role binding with the setting over it.
func (e *Engine) askSessionBinding(ctx context.Context, spec OpenRequest, setting map[string]string) (sessionBindingAnswer, error) {
	var answer sessionBindingAnswer
	request := map[string]any{
		"role": spec.Role, "repository": spec.Repository, "workstreamRepository": spec.WorkstreamRepository,
		"workstream": spec.Workstream, "issue": spec.Issue.Int64,
	}
	if setting != nil {
		request["setting"] = setting
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/issue-bindings/session", request, &answer); err != nil {
		return answer, err
	}
	return answer, answer.err()
}

// sessionBinding gives the binding of the session of spec, and its level, from the Bun server program.
func (e *Engine) sessionBinding(ctx context.Context, spec OpenRequest) (config.RoleBinding, string, error) {
	answer, err := e.askSessionBinding(ctx, spec, nil)
	if err != nil {
		return config.RoleBinding{}, "", err
	}
	return config.RoleBinding{Harness: config.Harness(answer.Harness), Model: answer.Model, Effort: answer.Effort, Context: answer.Context, Max: answer.Max}, answer.Level, nil
}

// sessionChange gives the binding of the session of spec and its binding with the setting, from the Bun server program.
func (e *Engine) sessionChange(ctx context.Context, spec OpenRequest, harness config.Harness, model, effort string) (current, next config.RoleBinding, err error) {
	answer, err := e.askSessionBinding(ctx, spec, map[string]string{"harness": string(harness), "model": model, "effort": effort})
	if err != nil {
		return config.RoleBinding{}, config.RoleBinding{}, err
	}
	current = config.RoleBinding{Harness: config.Harness(answer.Harness), Model: answer.Model, Effort: answer.Effort, Context: answer.Context, Max: answer.Max}
	n := answer.Next
	return current, config.RoleBinding{Harness: config.Harness(n.Harness), Model: n.Model, Effort: n.Effort, Context: n.Context, Max: n.Max}, nil
}

// IssueBinding gives the setting of role for the task issue or the Workstream issue, and tells if it exists.
// role is implementer, lead or operator.
func (e *Engine) IssueBinding(ctx context.Context, role, repository string, issue int64) (store.IssueBinding, bool, error) {
	row, err := e.queries.GetIssueBinding(ctx, store.GetIssueBindingParams{Repository: repository, Issue: issue, Role: role})
	if errors.Is(err, sql.ErrNoRows) {
		return store.IssueBinding{}, false, nil
	}
	return row, err == nil, err
}

// checkIssueBinding refuses a setting for the session of role, whose binding is current and whose binding with the setting is next, that the Roles page would refuse, and a setting whose
// access check fails.
func (e *Engine) checkIssueBinding(ctx context.Context, role string, current, next config.RoleBinding) error {
	roles, err := e.mergedRoles(ctx)
	if err != nil {
		return err
	}
	target := namedBinding(&roles, role)
	*target = next
	if err := e.checkRoles(&roles, role); err != nil {
		return refuse("%s", err)
	}
	if err := e.checkEffort(ctx, role, next); err != nil {
		return refuse("%s", err)
	}
	return e.checkChange(ctx, current, next)
}

// IssueSettingSpec is the session of a Role that a setting of an issue is for. Role is implementer, lead or operator, as
// in the table issue_bindings. Issue is 0 for a session with no task issue.
type IssueSettingSpec struct {
	Role                 string `json:"role"`
	Repository           string `json:"repository"`
	WorkstreamRepository string `json:"workstreamRepository"`
	Workstream           int64  `json:"workstream"`
	Issue                int64  `json:"issue"`
}

// issueNumber gives the number of the issue that the setting belongs to: the task issue, or the Workstream issue.
func (s IssueSettingSpec) issueNumber() int64 {
	if s.Issue != 0 {
		return s.Issue
	}
	return s.Workstream
}

// StoreIssueSetting refuses a setting for the session of spec, whose binding is current and whose binding with the setting is next, that the Roles page would
// refuse, and a setting whose access check fails. Else it stores the setting. The Bun server program calls it while it holds the lock of the Role
// writes, so a Role change cannot run between the check and the write.
func (e *Engine) StoreIssueSetting(ctx context.Context, spec IssueSettingSpec, current, next config.RoleBinding, harness config.Harness, model, effort string) error {
	if err := e.checkIssueBinding(ctx, spec.Role, current, next); err != nil {
		return err
	}
	return e.queries.UpsertIssueBinding(ctx, store.UpsertIssueBindingParams{
		Repository: spec.Repository,
		Issue:      spec.issueNumber(),
		Role:       spec.Role,
		Harness:    string(harness),
		Model:      model,
		Effort:     effort,
		UpdatedAt:  now(),
	})
}

// HasRepository tells if the Mobius App has access to the repository.
func (e *Engine) HasRepository(name string) bool {
	_, ok := e.github.Repository(name)
	return ok
}
