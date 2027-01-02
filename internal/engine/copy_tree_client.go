package engine

import (
	"context"
	"net/http"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
)

// syncCopy asks the Bun server program to copy the trees of the open Workstreams of the repository, and publishes the
// change when it changed the copy.
func (e *Engine) syncCopy(ctx context.Context, repository github.Repository) error {
	var answer struct {
		Changed bool `json:"changed"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/copy-tree/sync", map[string]any{"repository": repository.FullName}, &answer); err != nil {
		return err
	}
	if answer.Changed {
		e.publish(Change{Workstreams: true})
	}
	return nil
}
