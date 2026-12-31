package engine

import (
	"context"
	"net/http"
)

// syncMissingWorkstreams asks the Bun server program to check the missing Maintenance and Skills Workstreams. With
// onlyChanged, it checks only the organizations whose open Workstreams or their settings changed since their last check.
func (e *Engine) syncMissingWorkstreams(ctx context.Context, onlyChanged bool) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/missing-workstreams/sync", map[string]any{"organizations": e.github.Organizations(), "onlyChanged": onlyChanged}, nil)
}
