package engine

import (
	"context"
	"net/http"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
)

// requestStart sets the Start of the issue number in the Bun server program. It gives false when the issue has no row
// and GitHub does not give it or gives it closed.
func (e *Engine) requestStart(ctx context.Context, repository github.Repository, number int64, by string) (bool, error) {
	var answer struct {
		Started bool `json:"started"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/issues/request-start", map[string]any{"repository": repository.FullName, "number": number, "by": by}, &answer)
	return answer.Started, err
}

// clearStart clears the Start of the issue number in the Bun server program.
func (e *Engine) clearStart(ctx context.Context, repositoryName string, number int64) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/issues/clear-start", map[string]any{"repository": repositoryName, "number": number}, nil)
}

// upgradeReadyStarts asks the Bun server program to convert the open issues with mobius:ready into incoming start
// changes, one time on the first poll of a repository or after an upgrade.
func (e *Engine) upgradeReadyStarts(ctx context.Context, repository github.Repository) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/issues/upgrade-ready-starts", map[string]any{"repository": repository.FullName}, nil)
}
