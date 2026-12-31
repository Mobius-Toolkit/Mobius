package engine

import (
	"context"
	"net/http"
)

// Label is a Mobius label.
type Label struct {
	Name string `json:"name"`
	// Color is six hex digits with no "#".
	Color       string `json:"color"`
	Description string `json:"description"`
}

// The names of the Mobius labels that the Mobius tools use.
const (
	workstreamLabel  = "mobius:workstream"
	autopilotLabel   = "mobius:autopilot"
	autoMergeLabel   = "mobius:auto-merge"
	triageLabel      = "mobius:triage"
	readyLabel       = "mobius:ready"
	evergreenLabel   = "mobius:evergreen"
	maintenanceLabel = "mobius:maintenance"
	skillsLabel      = "mobius:skills"
	bucketLabel      = "mobius:bucket"
	projectLabel     = "mobius:project"
)

// The status values of a label check and of a permission check.
const (
	Present = "present"
	Missing = "missing"
	// NotAccepted is a permission that the App has and the installation does not.
	NotAccepted = "not-accepted"
)

// LabelCheck is the status of a Mobius label in a repository.
type LabelCheck struct {
	Label  Label  `json:"label"`
	Status string `json:"status"`
	// Found is the color on GitHub for wrong-color, and the name on GitHub for wrong-case.
	Found   string `json:"found"`
	Fixable bool   `json:"fixable"`
}

// Labels gives the Mobius labels from the Bun server program.
func (e *Engine) Labels(ctx context.Context) ([]Label, error) {
	var answer struct {
		Labels []Label `json:"labels"`
	}
	err := e.bunCall(ctx, http.MethodGet, "/internal/labels", nil, &answer)
	return answer.Labels, err
}

// CheckLabels gives the status of each Mobius label in repository from the Bun server program.
func (e *Engine) CheckLabels(ctx context.Context, repository string) ([]LabelCheck, error) {
	var answer struct {
		Checks []LabelCheck `json:"checks"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/labels/check", map[string]any{"repository": repository}, &answer)
	return answer.Checks, err
}

// FixLabels creates the missing Mobius labels in repository and sets the fixed color of each
// Mobius label with a different color, in the Bun server program.
func (e *Engine) FixLabels(ctx context.Context, repository string) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/labels/fix", map[string]any{"repository": repository}, nil)
}
