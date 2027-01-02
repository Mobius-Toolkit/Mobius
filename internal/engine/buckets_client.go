package engine

import (
	"context"
	"log"
	"net/http"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
)

// fillBuckets asks the Bun server program to move the sub-issues of each Workstream of the repository that has too many
// direct sub-issues into buckets. A failure ends the step, and the next poll runs it again.
func (e *Engine) fillBuckets(ctx context.Context, repository github.Repository) {
	if err := e.bunCall(ctx, http.MethodPost, "/internal/buckets/fill", map[string]any{"repository": repository.FullName}, nil); err != nil {
		log.Printf("fill the buckets of %s: %v", repository.FullName, err)
	}
}
