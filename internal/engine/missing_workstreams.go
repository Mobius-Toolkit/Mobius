package engine

import (
	"context"
	"net/http"
)

// The kinds of the Inbox items of a missing Workstream.
const (
	missingMaintenanceKind = "missing maintenance"
	missingSkillsKind      = "missing skills"
)

func missingWorkstreamKind(kind string) bool {
	return kind == missingMaintenanceKind || kind == missingSkillsKind
}

// syncMissingWorkstreams asks the Bun server program to check the missing Maintenance and Skills Workstreams. With
// onlyChanged, it checks only the organizations whose open Workstreams or their settings changed since their last check.
func (e *Engine) syncMissingWorkstreams(ctx context.Context, onlyChanged bool) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/missing-workstreams/sync", map[string]any{"organizations": e.github.Organizations(), "onlyChanged": onlyChanged}, nil)
}

// dismissMissingWorkstream stores that the Owner dismissed the kind for the organization, so the check adds no new item.
func (e *Engine) dismissMissingWorkstream(ctx context.Context, organization, kind string) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/missing-workstreams/dismissal", map[string]any{"organization": organization, "kind": kind}, nil)
}
