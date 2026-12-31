package engine

import (
	"context"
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
