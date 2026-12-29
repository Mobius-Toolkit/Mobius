package engine

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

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

// accessState is the result of the access check of a key that has one.
type accessState struct {
	passed bool
	// reason is the error text of the Harness when the check failed.
	reason string
}

// accessHold gives the wait of a session with binding, or the zero queueWait when the access check of its key passed.
func (e *Engine) accessHold(ctx context.Context, binding config.RoleBinding) (queueWait, error) {
	key := keyOf(binding)
	states, err := e.accessStates(ctx, []accessKey{key})
	if err != nil {
		return queueWait{}, err
	}
	state, checked := states[key]
	switch {
	case !checked:
		return queueWait{waitNoAccess, fmt.Sprintf("waits for the access check of %s %s", key.harness, key.model)}, nil
	case !state.passed:
		return queueWait{waitNoAccess, "access check failed: " + state.reason}, nil
	}
	return queueWait{}, nil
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

// syncAccessItems gives each failed key of uses one open Inbox item in each organization, and dismisses each open item
// whose key passed or is not in uses.
func (e *Engine) syncAccessItems(ctx context.Context, uses map[accessKey][]string) error {
	items, err := e.Inbox(ctx)
	if err != nil {
		return err
	}
	keys := make([]accessKey, 0, len(uses))
	for key := range uses {
		keys = append(keys, key)
	}
	states, err := e.accessStates(ctx, keys)
	if err != nil {
		return err
	}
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
