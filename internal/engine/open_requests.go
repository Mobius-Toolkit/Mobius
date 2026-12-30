package engine

import (
	"context"
	"net/http"
)

// openRequests gives the section of a first prompt with the open requests of the chat key. The Bun server program
// writes it.
func (e *Engine) openRequests(ctx context.Context, key ChatKey) (string, error) {
	var answer struct {
		Section string `json:"section"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/open-requests", map[string]any{"organization": key.Organization, "repository": key.Repository, "workstream": key.Workstream}, &answer)
	return answer.Section, err
}
