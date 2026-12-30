package api

import (
	"context"
	"net/http"
	"time"
)

// HeldWork is an open issue with work that an off switch holds.
type HeldWork struct {
	// Kind is the switch that holds the work
	Kind string `gork:"kind" validate:"oneof=start merge repairs"`
	// Repository is the repository of the issue as "owner/name"
	Repository string `gork:"repository"`
	// Issue is the number of the issue
	Issue int64 `gork:"issue"`
	// Title is the title of the issue
	Title string `gork:"title"`
	// WorkstreamRepository is the repository of the Workstream issue as "owner/name"
	WorkstreamRepository string `gork:"workstreamRepository"`
	// Workstream is the number of the Workstream issue
	Workstream int64 `gork:"workstream"`
	// WorkstreamTitle is the title of the Workstream issue
	WorkstreamTitle string `gork:"workstreamTitle"`
	// HeldAt is the time of the first hold
	HeldAt time.Time `gork:"heldAt"`
}

// Switches is the state of the global switches. true means on.
type Switches struct {
	// Start is true when Mobius starts tasks and sessions of tasks
	Start bool `gork:"start"`
	// Merge is true when Mobius merges automatically
	Merge bool `gork:"merge"`
	// Repairs is true when Mobius starts the tasks of its own repair issues
	Repairs bool `gork:"repairs"`
	// Held is the open issues with work that an off switch holds, the oldest first
	Held []HeldWork `gork:"held"`
}

// switches reads the state of the global switches from the Bun server program.
func (h *handlers) switches(ctx context.Context) (Switches, error) {
	var answer Envelope[Switches]
	if err := h.engine.CallBun(ctx, http.MethodGet, "/api/switches", nil, &answer); err != nil {
		return Switches{}, err
	}
	return answer.Data, nil
}
