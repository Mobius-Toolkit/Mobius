package engine

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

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

// sessionBinding gives the binding of the session of spec, and its level. The first setting of the task, the Workstream
// or the Role wins. A setting gives the Harness, the model and the effort over the Role binding in roles. The caller
// can hold the lock of rolesMu, so sessionBinding does not read e.roles.
func (e *Engine) sessionBinding(ctx context.Context, roles *config.Roles, spec OpenRequest) (config.RoleBinding, string, error) {
	binding, ok := roleBinding(roles, spec.Role)
	if !ok {
		return config.RoleBinding{}, "", fmt.Errorf("the Role %s has no Role binding", spec.Role)
	}
	role := issueBindingRole(spec.Role)
	if role == "" {
		return binding, LevelRole, nil
	}
	type place struct {
		repository string
		issue      int64
		level      string
	}
	var places []place
	if spec.Role == ImplementerRole && spec.Issue.Valid {
		places = append(places, place{spec.Repository, spec.Issue.Int64, LevelTask})
	}
	places = append(places, place{spec.WorkstreamRepository, spec.Workstream, LevelWorkstream})
	for _, p := range places {
		row, err := e.queries.GetIssueBinding(ctx, store.GetIssueBindingParams{Repository: p.repository, Issue: p.issue, Role: role})
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return config.RoleBinding{}, "", err
		}
		return withSetting(binding, config.Harness(row.Harness), row.Model, row.Effort), p.level, nil
	}
	return binding, LevelRole, nil
}

// withSetting gives binding with the Harness, the model and the effort of a setting. The Context of the Role stays when
// the Harness has a context limit.
func withSetting(binding config.RoleBinding, harness config.Harness, model, effort string) config.RoleBinding {
	binding.Harness, binding.Model, binding.Effort = harness, model, effort
	if !harness.HasContextLimit() {
		binding.Context = 0
	}
	return binding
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

// checkIssueBinding refuses a setting for the session of spec that the Roles page would refuse, and a setting whose
// access check fails. The caller holds roleWriteMu.
func (e *Engine) checkIssueBinding(ctx context.Context, spec OpenRequest, harness config.Harness, model, effort string) error {
	roles := e.mergedRoles()
	current, _, err := e.sessionBinding(ctx, &roles, spec)
	if err != nil {
		return err
	}
	role := issueBindingRole(spec.Role)
	target := namedBinding(&roles, role)
	next := withSetting(*target, harness, model, effort)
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

func (s IssueSettingSpec) request() (OpenRequest, error) {
	request := OpenRequest{Repository: s.Repository, WorkstreamRepository: s.WorkstreamRepository, Workstream: s.Workstream}
	switch s.Role {
	case "implementer":
		request.Role = ImplementerRole
	case "lead":
		request.Role = LeadRole
	case "operator":
		request.Role = OperatorRole
	default:
		return OpenRequest{}, refuse("The Role %s has no setting for an issue.", s.Role)
	}
	request.Issue = sql.NullInt64{Int64: s.Issue, Valid: s.Issue != 0}
	return request, nil
}

// IssueSettingBinding gives the binding of the session of spec and its level, for the Bun server program.
func (e *Engine) IssueSettingBinding(ctx context.Context, spec IssueSettingSpec) (config.RoleBinding, string, error) {
	request, err := spec.request()
	if err != nil {
		return config.RoleBinding{}, "", err
	}
	roles := e.mergedRoles()
	return e.sessionBinding(ctx, &roles, request)
}

// StoreIssueSetting refuses a setting for the session of spec that the Roles page would refuse, and a setting whose
// access check fails. Else it stores the setting. The check and the write hold roleWriteMu together, so a Role change
// cannot run between them.
func (e *Engine) StoreIssueSetting(ctx context.Context, spec IssueSettingSpec, harness config.Harness, model, effort string) error {
	request, err := spec.request()
	if err != nil {
		return err
	}
	e.roleWriteMu.Lock()
	defer e.roleWriteMu.Unlock()
	if err := e.checkIssueBinding(ctx, request, harness, model, effort); err != nil {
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
