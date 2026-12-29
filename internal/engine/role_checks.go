package engine

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/coder/acp-go-sdk"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/runner"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// accessRetry is the time after which the engine checks a failed key again.
const accessRetry = time.Hour

const accessDocs = "https://github.com/Mobius-Toolkit/Mobius/blob/main/docs/install.md#3-install-and-log-in-to-the-harnesses"

// accessKey is the access that a Role binding needs. Roles with the same key share one check.
type accessKey struct {
	harness       config.Harness
	model, effort string
}

func keyOf(binding config.RoleBinding) accessKey {
	return accessKey{binding.Harness, binding.Model, binding.Effort}
}

func (k accessKey) title() string {
	title := fmt.Sprintf("Access check failed: %s %s", k.harness, k.model)
	if k.effort != "" {
		title += " " + k.effort
	}
	return title
}

// accessState is the result of the access check of a key. A key with no state is in the check.
type accessState struct {
	passed bool
	// reason is the error text of the Harness when the check failed.
	reason string
	at     time.Time
}

// accessHold gives the wait of a session with binding, or the zero queueWait when the access check of its key passed.
func (e *Engine) accessHold(binding config.RoleBinding) queueWait {
	key := keyOf(binding)
	e.accessMu.Lock()
	state, checked := e.access[key]
	e.accessMu.Unlock()
	switch {
	case !checked:
		return queueWait{waitNoAccess, fmt.Sprintf("waits for the access check of %s %s", key.harness, key.model)}
	case !state.passed:
		return queueWait{waitNoAccess, "access check failed: " + state.reason}
	}
	return queueWait{}
}

func (e *Engine) setAccess(key accessKey, err error) {
	state := accessState{passed: err == nil, at: e.timeNow()}
	if err != nil {
		state.reason = err.Error()
	}
	e.accessMu.Lock()
	e.access[key] = state
	e.accessMu.Unlock()
	e.notifyPauses()
	e.WakeQueue()
}

func (e *Engine) removeAccess(key accessKey) {
	e.accessMu.Lock()
	delete(e.access, key)
	e.accessMu.Unlock()
	e.notifyPauses()
	e.WakeQueue()
}

// accessDue tells if key has no check, or failed an hour ago or earlier. A key whose Harness has a pause has no check due.
func (e *Engine) accessDue(ctx context.Context, key accessKey) bool {
	if _, err := e.queries.GetHarnessPause(ctx, string(key.harness)); err == nil {
		return false
	}
	e.accessMu.Lock()
	defer e.accessMu.Unlock()
	state, checked := e.access[key]
	return !checked || !state.passed && e.timeNow().Sub(state.at) >= accessRetry
}

// runAccess sends the access prompt to the Harness of key in a new directory.
func (e *Engine) runAccess(ctx context.Context, key accessKey) error {
	dir, err := os.MkdirTemp("", "mobius-access-")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(dir) }()
	return runner.CheckAccess(ctx, key.harness, key.model, key.effort, dir, dir, runner.AgentPath(e.config.DataDir, e.agents.Path))
}

// accessUses gives the users of each access key, and the keys in the order of their first user. A user is a Role of roles,
// or the open task issue or the copied Workstream issue that has a setting.
func (e *Engine) accessUses(ctx context.Context, roles *config.Roles) (map[accessKey][]string, []accessKey, error) {
	settings, err := e.queries.ListLiveIssueBindings(ctx)
	if err != nil {
		return nil, nil, err
	}
	uses := map[accessKey][]string{}
	var keys []accessKey
	use := func(key accessKey, user string) {
		if _, listed := uses[key]; !listed {
			keys = append(keys, key)
		}
		if !slices.Contains(uses[key], user) {
			uses[key] = append(uses[key], user)
		}
	}
	for _, named := range roles.Bindings() {
		use(keyOf(*named.Binding), named.Role)
	}
	more, err := e.implementerBindings(ctx)
	if err != nil {
		return nil, nil, err
	}
	for _, b := range more {
		use(keyOf(b.Binding), ImplementerRole)
	}
	for _, setting := range settings {
		workstream, err := e.queries.HasCopiedWorkstreamAnyCase(ctx, store.HasCopiedWorkstreamAnyCaseParams{Repository: setting.Repository, Number: setting.Issue})
		if err != nil {
			return nil, nil, err
		}
		user := fmt.Sprintf("%s of %s#%d", setting.Role, setting.Repository, setting.Issue)
		if workstream {
			user = fmt.Sprintf("%s of Workstream %s#%d", setting.Role, setting.Repository, setting.Issue)
		}
		use(accessKey{config.Harness(setting.Harness), setting.Model, setting.Effort}, user)
	}
	return uses, keys, nil
}

// checkAccess checks the key of each Role binding and of each setting of a task or a Workstream that has no check or
// that failed an hour ago, one key at a time. Then it adds an Inbox item for each failed key, and dismisses the item of
// each key that passed or that nothing uses.
func (e *Engine) checkAccess(ctx context.Context) {
	roles, err := e.mergedRoles(ctx)
	if err != nil {
		log.Printf("access check roles: %v", err)
		return
	}
	uses, keys, err := e.accessUses(ctx, &roles)
	if err != nil {
		log.Printf("access check keys: %v", err)
		return
	}
	for _, key := range keys {
		if !e.accessDue(ctx, key) {
			continue
		}
		err := e.runAccess(ctx, key)
		if ctx.Err() != nil {
			return
		}
		var requestErr *acp.RequestError
		if errors.As(err, &requestErr) {
			paused, pauseErr := e.pauseQuiet(ctx, key.harness, requestErr)
			if pauseErr != nil {
				log.Printf("pause %s: %v", key.harness, pauseErr)
				return
			}
			if paused.Paused {
				e.removeAccess(key)
				log.Printf("usage limit of %s in access check: pause until %s", key.harness, *paused.Until)
				continue
			}
		}
		e.setAccess(key, err)
	}
	if err := e.syncAccessItems(ctx, uses); err != nil {
		log.Printf("access check items: %v", err)
	}
}

// checkChange runs the access check of next when its key differs from the key of current. It refuses a failed check.
func (e *Engine) checkChange(ctx context.Context, current, next config.RoleBinding) error {
	key := keyOf(next)
	if key == keyOf(current) {
		return nil
	}
	if err := e.runAccess(ctx, key); err != nil {
		return refuse("access check failed: %s", err)
	}
	e.setAccess(key, nil)
	return nil
}

// syncAccessItems gives each failed key of uses one open Inbox item in each organization, and dismisses each open item
// whose key passed or is not in uses.
func (e *Engine) syncAccessItems(ctx context.Context, uses map[accessKey][]string) error {
	items, err := e.Inbox(ctx)
	if err != nil {
		return err
	}
	e.accessMu.Lock()
	states := make(map[accessKey]accessState, len(uses))
	for key := range uses {
		if state, checked := e.access[key]; checked {
			states[key] = state
		}
	}
	e.accessMu.Unlock()
	titles := map[string]accessKey{}
	for key := range uses {
		titles[key.title()] = key
	}
	open := map[[2]string]bool{}
	for _, item := range items {
		if item.Kind != accessCheckKind {
			continue
		}
		key, used := titles[item.Title]
		if state, checked := states[key]; !used || checked && state.passed {
			if err := e.Dismiss(ctx, item.ID); err != nil {
				return err
			}
			continue
		}
		open[[2]string{item.Organization, item.Title}] = true
	}
	var failed []accessKey
	for key, state := range states {
		if !state.passed {
			failed = append(failed, key)
		}
	}
	slices.SortFunc(failed, func(a, b accessKey) int { return strings.Compare(a.title(), b.title()) })
	for _, key := range failed {
		for _, organization := range e.github.Organizations() {
			if open[[2]string{organization, key.title()}] {
				continue
			}
			err := e.addInboxItem(ctx, store.AddInboxItemParams{
				Kind:         accessCheckKind,
				Organization: organization,
				Title:        key.title(),
				Reason:       states[key].reason,
				Text:         accessText(key, uses[key], states[key].reason),
				Link:         accessDocs,
			})
			if err != nil {
				return err
			}
		}
	}
	return nil
}

func accessText(key accessKey, roles []string, reason string) string {
	effort := "no effort"
	if key.effort != "" {
		effort = "the effort " + key.effort
	}
	return fmt.Sprintf("The Harness %s refused the access check for the model %s and %s. These roles use it: %s. Mobius holds the new sessions of these roles. It checks again each hour.\n\n%s",
		key.harness, key.model, effort, strings.Join(roles, ", "), reason)
}
