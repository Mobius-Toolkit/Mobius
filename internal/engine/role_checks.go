package engine

import (
	"context"
	"fmt"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
)

// accessKey is the access that a Role binding needs. Roles with the same key share one check.
type accessKey struct {
	harness       config.Harness
	model, effort string
}

func keyOf(binding config.RoleBinding) accessKey {
	return accessKey{binding.Harness, binding.Model, binding.Effort}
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
