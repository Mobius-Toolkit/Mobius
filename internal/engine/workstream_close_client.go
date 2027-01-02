package engine

import (
	"context"
	"net/http"
)

// closeUncopiedSubIssues asks the Bun server program to close the open sub-issues of the Workstream that no tree holds.
func (e *Engine) closeUncopiedSubIssues(ctx context.Context, repository string, workstream int64) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/workstream-close/close-uncopied", map[string]any{"repository": repository, "number": workstream}, nil)
}

// closeWorkstream asks the Bun server program to end the work of the Workstream and to close its pull requests and the
// issues below it.
func (e *Engine) closeWorkstream(ctx context.Context, repository string, workstream int64) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/workstream-close/close", map[string]any{"repository": repository, "number": workstream}, nil)
}

// closeTreeIssue asks the Bun server program to close the issue number with reason, as an own write.
func (e *Engine) closeTreeIssue(ctx context.Context, repository string, number int64, reason string) error {
	request := map[string]any{"repository": repository, "number": number, "reason": reason}
	return e.bunCall(ctx, http.MethodPost, "/internal/workstream-close/close-tree-issue", request, nil)
}
