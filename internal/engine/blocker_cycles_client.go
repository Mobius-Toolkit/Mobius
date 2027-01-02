package engine

import (
	"context"
	"log"
	"net/http"
)

// reportBlockerCycles asks the Bun server program to tell the Lead of each Workstream that has an issue in a cycle of
// blockers. A failure ends the step, and the next poll runs it again.
func (e *Engine) reportBlockerCycles(ctx context.Context) {
	if err := e.bunCall(ctx, http.MethodPost, "/internal/blocker-cycles/report", map[string]any{}, nil); err != nil {
		log.Printf("report the cycles of blockers: %v", err)
	}
}
