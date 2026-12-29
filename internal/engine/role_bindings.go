package engine

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/runner"
)

// rolesTimeout is the time that a read of the Roles from the Bun server program can take.
const rolesTimeout = 10 * time.Second

// ImplementerBinding is a row of implementer_bindings.
type ImplementerBinding struct {
	ID      int64
	Binding config.RoleBinding
}

// BindingSpec is the JSON form of a RoleBinding in the routes between the Go host and the Bun server program.
type BindingSpec struct {
	Harness string `json:"harness"`
	Model   string `json:"model"`
	Effort  string `json:"effort"`
	Context int    `json:"context"`
	Max     int    `json:"max"`
}

func (b BindingSpec) binding() config.RoleBinding {
	return config.RoleBinding{Harness: config.Harness(b.Harness), Model: b.Model, Effort: b.Effort, Context: b.Context, Max: b.Max}
}

// namedBinding gives the binding of the Role name in roles, or nil.
func namedBinding(roles *config.Roles, name string) *config.RoleBinding {
	for _, b := range roles.Bindings() {
		if b.Role == name {
			return b.Binding
		}
	}
	return nil
}

// fetchRoles reads the Roles of config.toml with the role_settings rows over them from the Bun server program, and the
// names of the Roles that have a row.
func (e *Engine) fetchRoles(ctx context.Context) (config.Roles, []string, error) {
	var answer struct {
		Roles []struct {
			Role string `json:"role"`
			BindingSpec
			Set bool `json:"set"`
		} `json:"roles"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/roles/merged", map[string]any{}, &answer); err != nil {
		return config.Roles{}, nil, err
	}
	roles := e.config.Roles
	var set []string
	for _, role := range answer.Roles {
		if target := namedBinding(&roles, role.Role); target != nil {
			*target = role.binding()
		}
		if role.Set {
			set = append(set, role.Role)
		}
	}
	return roles, set, nil
}

// mergedRoles gives the Roles of config.toml with the role_settings rows over them. When the Bun server program does not
// answer, it gives the Roles of config.toml.
func (e *Engine) mergedRoles() config.Roles {
	ctx, cancel := context.WithTimeout(context.Background(), rolesTimeout)
	defer cancel()
	roles, _, err := e.fetchRoles(ctx)
	if err != nil {
		log.Printf("read the Roles: %v", err)
		return e.config.Roles
	}
	return roles
}

// roleBinding gives the merged binding of role, a Role of the sessions table.
func (e *Engine) roleBinding(role string) (config.RoleBinding, bool) {
	roles := e.mergedRoles()
	return roleBinding(&roles, role)
}

// implementerBindings gives the Implementer bindings after the first binding, in the order of their id.
func (e *Engine) implementerBindings() []ImplementerBinding {
	ctx, cancel := context.WithTimeout(context.Background(), rolesTimeout)
	defer cancel()
	var answer struct {
		Bindings []struct {
			ID int64 `json:"id"`
			BindingSpec
		} `json:"bindings"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/roles/implementer-bindings", map[string]any{}, &answer); err != nil {
		log.Printf("read the Implementer bindings: %v", err)
		return nil
	}
	more := make([]ImplementerBinding, 0, len(answer.Bindings))
	for _, b := range answer.Bindings {
		more = append(more, ImplementerBinding{ID: b.ID, Binding: b.binding()})
	}
	return more
}

// bindingList gives first with the id 0, and then more.
func bindingList(first config.RoleBinding, more []ImplementerBinding) []ImplementerBinding {
	return append([]ImplementerBinding{{Binding: first}}, more...)
}

// implementerList gives the bindings of the Implementer in the order of the list: the first binding with the id 0, and
// then the other bindings.
func (e *Engine) implementerList() []ImplementerBinding {
	roles := e.mergedRoles()
	return bindingList(roles.Implementer, e.implementerBindings())
}

// implementerMax gives the sum of the max of the Implementer bindings that have no hold.
func (e *Engine) implementerMax(ctx context.Context) (int, error) {
	slots, err := e.implementerSlots(ctx, OpenRequest{})
	if err != nil {
		return 0, err
	}
	total := 0
	for _, c := range slots.choices {
		if c.hold.none() {
			total += c.Binding.Max
		}
	}
	return total, nil
}

// checkStoredRoles checks the Roles of the UI with the rules of config.toml. It fails when the result is not valid.
func (e *Engine) checkStoredRoles(ctx context.Context) error {
	merged, changed, err := e.fetchRoles(ctx)
	if err != nil {
		return err
	}
	if err := e.checkRoles(&merged, changed...); err != nil {
		return fmt.Errorf("role settings of the UI: %w", err)
	}
	for _, b := range e.implementerBindings() {
		roles := e.config.Roles
		roles.Implementer = b.Binding
		if err := e.checkRoles(&roles, "implementer"); err != nil {
			return fmt.Errorf("role settings of the UI: %w", err)
		}
	}
	return nil
}

// checkRoles checks roles with the rules of config.toml. It also checks that the program of the Harness of each Role in
// changed is on the PATH of the agents.
func (e *Engine) checkRoles(roles *config.Roles, changed ...string) error {
	if err := config.CheckRoles(roles); err != nil {
		return err
	}
	path := runner.AgentPath(e.config.DataDir, e.agents.Path)
	for _, role := range changed {
		program := runner.Program(namedBinding(roles, role).Harness)
		if len(runner.Missing(path, program)) > 0 {
			return fmt.Errorf("roles.%s.harness: %s is not on the PATH of the agents", role, program)
		}
	}
	return nil
}

// RoleBindingSpec is the binding of the Role Role in a request of the Bun server program.
type RoleBindingSpec struct {
	Role string `json:"role"`
	BindingSpec
}

// CheckRoleSpecs gives the reason that config.toml would refuse the Roles of specs, or that the program of the Harness
// of a Role in changed is not on the PATH of the agents. It gives an empty text when the check passes.
func (e *Engine) CheckRoleSpecs(specs []RoleBindingSpec, changed []string) string {
	roles := e.config.Roles
	for _, spec := range specs {
		if target := namedBinding(&roles, spec.Role); target != nil {
			*target = spec.binding()
		}
	}
	if err := e.checkRoles(&roles, changed...); err != nil {
		return err.Error()
	}
	return ""
}

// CheckRoleAccess gives the reason that the access check of next fails, when its key differs from the key of current.
// It gives an empty text when the check passes.
func (e *Engine) CheckRoleAccess(ctx context.Context, current, next BindingSpec) string {
	if err := e.checkChange(ctx, current.binding(), next.binding()); err != nil {
		return err.Error()
	}
	return ""
}

// WakeCheckSlots wakes the sessions that wait for a check slot, after a change of the Roles.
func (e *Engine) WakeCheckSlots() {
	e.pausesChanged.notify()
}
