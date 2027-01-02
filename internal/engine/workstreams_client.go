package engine

import (
	"context"
	"net/http"
)

// setBrief asks the Bun server program to write brief into the open Workstream row and to send the body change. It
// gives the id of the outgoing change, or 0 when the Workstream is not open.
func (e *Engine) setBrief(ctx context.Context, repository string, number int64, brief string) (int64, error) {
	var answer struct {
		ID int64 `json:"id"`
	}
	request := map[string]any{"repository": repository, "number": number, "brief": brief}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/workstreams/set-brief", request, &answer); err != nil {
		return 0, err
	}
	return answer.ID, nil
}

// setTitle asks the Bun server program to write title into the Workstream row and to send the title change.
func (e *Engine) setTitle(ctx context.Context, repository string, number int64, title string) error {
	request := map[string]any{"repository": repository, "number": number, "title": title}
	return e.bunCall(ctx, http.MethodPost, "/internal/workstreams/set-title", request, nil)
}

// setLevel asks the Bun server program to set the Autopilot level and to send the label changes. A Workstream with no
// row changes nothing.
func (e *Engine) setLevel(ctx context.Context, repository string, number int64, level string) error {
	request := map[string]any{"repository": repository, "number": number, "level": level}
	return e.bunCall(ctx, http.MethodPost, "/internal/workstreams/set-level", request, nil)
}

// changeLevel asks the Bun server program to set the Autopilot level of the Workstream with title, to publish the
// change, and to add the Lead event when the level differs from the old level. actor names who changed the level.
func (e *Engine) changeLevel(ctx context.Context, repository string, number int64, title, level, actor string) error {
	request := map[string]any{"repository": repository, "number": number, "title": title, "level": level, "actor": actor}
	return e.bunCall(ctx, http.MethodPost, "/internal/workstreams/change-level", request, nil)
}

// setEvergreen asks the Bun server program to set the evergreen setting, to send the label change and to publish the
// change.
func (e *Engine) setEvergreen(ctx context.Context, repository string, number int64, on bool) error {
	request := map[string]any{"repository": repository, "number": number, "on": on}
	return e.bunCall(ctx, http.MethodPost, "/internal/workstreams/set-evergreen", request, nil)
}
