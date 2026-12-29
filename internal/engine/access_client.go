package engine

import (
	"context"
	"net/http"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
)

// AccessKeySpec is the JSON form of an accessKey in the routes between the Go host and the Bun server program.
type AccessKeySpec struct {
	Harness string `json:"harness"`
	Model   string `json:"model"`
	Effort  string `json:"effort"`
}

// accessStates gives the access check result of each key that has one. The Bun server program holds the results and
// runs the checks.
func (e *Engine) accessStates(ctx context.Context, keys []accessKey) (map[accessKey]accessState, error) {
	request := struct {
		Keys []AccessKeySpec `json:"keys"`
	}{make([]AccessKeySpec, 0, len(keys))}
	for _, key := range keys {
		request.Keys = append(request.Keys, AccessKeySpec{string(key.harness), key.model, key.effort})
	}
	var answer struct {
		States []struct {
			Checked bool   `json:"checked"`
			Passed  bool   `json:"passed"`
			Reason  string `json:"reason"`
		} `json:"states"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/access/states", request, &answer); err != nil {
		return nil, err
	}
	states := make(map[accessKey]accessState, len(keys))
	for i, key := range keys {
		if i < len(answer.States) && answer.States[i].Checked {
			states[key] = accessState{answer.States[i].Passed, answer.States[i].Reason}
		}
	}
	return states, nil
}

// checkChange runs the access check of next on the Bun server program when its key differs from the key of current. It
// refuses a failed check.
func (e *Engine) checkChange(ctx context.Context, current, next config.RoleBinding) error {
	request := map[string]BindingSpec{"current": specOf(current), "next": specOf(next)}
	var answer struct {
		Refused string `json:"refused"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/access/check", request, &answer); err != nil {
		return err
	}
	if answer.Refused != "" {
		return refuse("%s", answer.Refused)
	}
	return nil
}

// AccessKeys gives the access key of each Role binding and of each setting of a task or a Workstream, and the time of
// the engine that the retry of a failed key counts from.
func (e *Engine) AccessKeys(ctx context.Context) ([]AccessKeySpec, time.Time, error) {
	roles, err := e.mergedRoles(ctx)
	if err != nil {
		return nil, time.Time{}, err
	}
	_, keys, err := e.accessUses(ctx, &roles)
	if err != nil {
		return nil, time.Time{}, err
	}
	list := make([]AccessKeySpec, 0, len(keys))
	for _, key := range keys {
		list = append(list, AccessKeySpec{string(key.harness), key.model, key.effort})
	}
	return list, e.timeNow(), nil
}

// SyncAccess gives each failed access key one open Inbox item in each organization, and dismisses each open item whose
// key passed or that nothing uses.
func (e *Engine) SyncAccess(ctx context.Context) error {
	roles, err := e.mergedRoles(ctx)
	if err != nil {
		return err
	}
	uses, _, err := e.accessUses(ctx, &roles)
	if err != nil {
		return err
	}
	return e.syncAccessItems(ctx, uses)
}
