package engine

import (
	"context"
	"database/sql"
	"net/http"
	"time"

	gh "github.com/google/go-github/v93/github"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

type incomingEvent struct {
	ID        int64  `json:"id"`
	Event     string `json:"event"`
	Actor     string `json:"actor"`
	Label     string `json:"label"`
	RenamedTo string `json:"renamedTo"`
	CreatedAt string `json:"createdAt"`
}

// eventItem holds the events of an issue number that the poll reads. The flags tell which events of the issue the Bun
// server program keeps.
type eventItem struct {
	Number     int64           `json:"number"`
	Changing   bool            `json:"changing"`
	Triaging   bool            `json:"triaging"`
	HasReady   bool            `json:"hasReady"`
	StateIssue bool            `json:"stateIssue"`
	Events     []incomingEvent `json:"events"`
}

type bodyChange struct {
	ExternalID string `json:"externalId"`
	Number     int64  `json:"number"`
	Field      string `json:"field"`
	Change     string `json:"change"`
	Actor      string `json:"actor"`
	Metadata   string `json:"metadata"`
	Status     string `json:"status"`
	CreatedAt  string `json:"createdAt"`
}

func incomingEventOf(event *gh.IssueEvent) incomingEvent {
	return incomingEvent{
		ID:        event.GetID(),
		Event:     event.GetEvent(),
		Actor:     event.GetActor().GetLogin(),
		Label:     event.GetLabel().GetName(),
		RenamedTo: event.GetRename().GetTo(),
		CreatedAt: event.GetCreatedAt().UTC().Format(time.RFC3339Nano),
	}
}

func bodyChangeOf(change store.AddIncomingChangeParams) bodyChange {
	return bodyChange{change.ExternalID, change.Number, change.Field, change.Change, change.Actor, change.Metadata, change.Status, change.CreatedAt}
}

// readEvents asks the Bun server program to add the incoming changes of the events and of the body changes, and to set
// the issue cursor, in one transaction.
func (e *Engine) readEvents(ctx context.Context, repository github.Repository, items []eventItem, bodyChanges []bodyChange, since, etag *string) error {
	request := map[string]any{
		"repository":  repository.FullName,
		"app":         appLogin(repository.AppSlug),
		"items":       append([]eventItem{}, items...),
		"bodyChanges": append([]bodyChange{}, bodyChanges...),
		"cursor":      map[string]any{"endpoint": issuesEndpoint, "since": since, "etag": etag},
	}
	return e.bunCall(ctx, http.MethodPost, "/internal/incoming/read-events", request, nil)
}

// eventFieldIs tells if the Bun server program gives the field to the event.
func (e *Engine) eventFieldIs(ctx context.Context, event *gh.IssueEvent, field string) (bool, error) {
	var answer struct {
		Fields []*string `json:"fields"`
	}
	request := map[string]any{"events": []incomingEvent{incomingEventOf(event)}}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/incoming/fields", request, &answer); err != nil {
		return false, err
	}
	return len(answer.Fields) == 1 && answer.Fields[0] != nil && *answer.Fields[0] == field, nil
}

type ownWriteAnswer struct {
	ID int64 `json:"id"`
}

// addOwnWrite stores that the send of the field of the issue number writes the change kind, so the poll finds no
// incoming change in the event of that write. The label is "" for a write with no label. It gives the id of the row.
func (e *Engine) addOwnWrite(ctx context.Context, repository string, number int64, field, label, kind string) (int64, error) {
	var answer ownWriteAnswer
	request := map[string]any{"repository": repository, "number": number, "field": field, "label": label, "kind": kind}
	err := e.bunCall(ctx, http.MethodPost, "/internal/own-writes/add", request, &answer)
	return answer.ID, err
}

func (e *Engine) addParentOwnWrite(ctx context.Context, repository string, number int64, parentRepository string, parent int64, kind string) (int64, error) {
	var answer ownWriteAnswer
	request := map[string]any{"repository": repository, "number": number, "parentRepository": parentRepository, "parent": parent, "kind": kind}
	err := e.bunCall(ctx, http.MethodPost, "/internal/own-writes/add-parent", request, &answer)
	return answer.ID, err
}

func (e *Engine) addBlockerOwnWrite(ctx context.Context, repository string, number int64, blockerRepository string, blocker int64, kind string) (int64, error) {
	var answer ownWriteAnswer
	request := map[string]any{"repository": repository, "number": number, "blockerRepository": blockerRepository, "blocker": blocker, "kind": kind}
	err := e.bunCall(ctx, http.MethodPost, "/internal/own-writes/add-blocker", request, &answer)
	return answer.ID, err
}

type treeIssueAnswer struct {
	Issue *struct {
		ID                   int64   `json:"id"`
		Repository           string  `json:"repository"`
		Number               *int64  `json:"number"`
		Body                 string  `json:"body"`
		State                string  `json:"state"`
		Workstream           *int64  `json:"workstream"`
		Kind                 string  `json:"kind"`
		Metadata             string  `json:"metadata"`
		WorkstreamRepository *string `json:"workstreamRepository"`
		WorkstreamNumber     *int64  `json:"workstreamNumber"`
	} `json:"issue"`
	InTree bool `json:"inTree"`
}

// treeIssueOf reads the row of the issue through the Bun server program, and tells if the issue is in a Workstream tree.
func (e *Engine) treeIssueOf(ctx context.Context, repository string, number int64) (store.GetTreeIssueRow, bool, error) {
	var answer treeIssueAnswer
	request := map[string]any{"repository": repository, "number": number}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/tree/issue", request, &answer); err != nil || answer.Issue == nil {
		return store.GetTreeIssueRow{}, false, err
	}
	issue := answer.Issue
	return store.GetTreeIssueRow{
		ID:                   issue.ID,
		Repository:           issue.Repository,
		Number:               nullInt64Of(issue.Number),
		Body:                 issue.Body,
		State:                issue.State,
		Workstream:           nullInt64Of(issue.Workstream),
		Kind:                 issue.Kind,
		Metadata:             issue.Metadata,
		WorkstreamRepository: nullStringOf(issue.WorkstreamRepository),
		WorkstreamNumber:     nullInt64Of(issue.WorkstreamNumber),
	}, answer.InTree, nil
}

// subtreeIDs gives the id of the issue root and the ids of its descendants. The Bun server program reads the committed
// state, so a caller inside a transaction has made no tree write before the call.
func (e *Engine) subtreeIDs(ctx context.Context, rootID int64) ([]int64, error) {
	var answer struct {
		IDs []int64 `json:"ids"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/tree/subtree", map[string]any{"root": rootID}, &answer)
	return answer.IDs, err
}

func nullInt64Of(value *int64) sql.NullInt64 {
	if value == nil {
		return sql.NullInt64{}
	}
	return sql.NullInt64{Int64: *value, Valid: true}
}

func nullStringOf(value *string) sql.NullString {
	if value == nil {
		return sql.NullString{}
	}
	return sql.NullString{String: *value, Valid: true}
}
