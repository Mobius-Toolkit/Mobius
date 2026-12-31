package engine

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
	gh "github.com/google/go-github/v93/github"
)

// setTriage sets the triage state of the issue number in the Bun server program, and it tells if the state changed.
func (e *Engine) setTriage(ctx context.Context, repository github.Repository, number int64, triage bool) (bool, error) {
	return e.setTriageAt(ctx, repository, number, triage, time.Time{})
}

// setTriageAt is setTriage with the text of the issue at the time at, when at is not zero. The time of the label event
// of an incoming change is such a time, so an edit of the author after the label does not change the text.
func (e *Engine) setTriageAt(ctx context.Context, repository github.Repository, number int64, triage bool, at time.Time) (bool, error) {
	request := map[string]any{"repository": repository.FullName, "number": number, "triage": triage}
	if !at.IsZero() {
		request["at"] = at.UTC().Format(time.RFC3339Nano)
	}
	var answer struct {
		Changed bool `json:"changed"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/issues/set-triage", request, &answer)
	return answer.Changed, err
}

// addTriageRows asks the Bun server program to add a row with the triage state for each open issue of repository that
// has the label mobius:triage and no row. It runs one time for each repository.
func (e *Engine) addTriageRows(ctx context.Context, repository github.Repository) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/issues/add-triage-rows", map[string]any{"repository": repository.FullName}, nil)
}

// hasTriageState tells if the issue has the label mobius:triage or a row in issues. The poll reads the events of such an
// issue, so it sees each change of the label.
func (e *Engine) hasTriageState(ctx context.Context, repository string, issue *gh.Issue) (bool, error) {
	var answer struct {
		Triage bool `json:"triage"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/issues/has-triage-state", map[string]any{"repository": repository, "number": issue.GetNumber(), "labeled": hasLabel(issue, triageLabel)}, &answer)
	return answer.Triage, err
}

func isTriageEvent(event *gh.IssueEvent) bool {
	field, _, ok := eventField(event)
	return ok && field == triageField
}

// applyTriageChange sets the triage state from the incoming change of the label mobius:triage, when its actor is a
// trusted user. For another actor, it adds an outgoing change, so the send writes the state of issues back. A change
// changes nothing when the Mobius App wrote the label later, because the row already has that state. The poll can read
// the event after the copy of the tree gave the row its state from the label, or after accept_issue changed the state.
func (e *Engine) applyTriageChange(ctx context.Context, repository github.Repository, change store.IncomingChange) error {
	repository = e.changeRepository(change.Repository, repository)
	if !e.trustedUser(change.Actor) {
		return e.writeBack(ctx, repository, change)
	}
	old, err := e.triageWrittenLater(ctx, repository, change)
	if err != nil || old {
		return err
	}
	var at time.Time
	if change.Change == labeledChange {
		var metadata struct{ At string }
		if err := json.Unmarshal([]byte(change.Metadata), &metadata); err != nil {
			return err
		}
		if metadata.At != "" {
			if at, err = time.Parse(time.RFC3339Nano, metadata.At); err != nil {
				return err
			}
		}
	}
	_, err = e.setTriageAt(ctx, repository, change.Number, change.Change == labeledChange, at)
	return err
}

// triageWrittenLater tells if the Mobius App wrote the label mobius:triage of the issue of the incoming change after
// the event of the change, or is about to write it. A pending outgoing change of the triage has not reached GitHub, so
// each event on GitHub is older than it, and its send writes the state of the row. The poll can also store the event
// of a person before it reads the event of a write of the App, so when it has no later event of the App, the function
// reads the events of the issue from GitHub. An issue that GitHub does not have has no write of the App.
func (e *Engine) triageWrittenLater(ctx context.Context, repository github.Repository, change store.IncomingChange) (bool, error) {
	id, err := strconv.ParseInt(change.ExternalID, 10, 64)
	if err != nil {
		return false, err
	}
	app := appLogin(repository.AppSlug)
	later, err := e.queries.HasLaterTriageChangeOfActor(ctx, store.HasLaterTriageChangeOfActorParams{
		Repository: change.Repository,
		Number:     change.Number,
		Actor:      app,
		After:      id,
	})
	if later || err != nil {
		return later, err
	}
	pending, err := e.queries.ListPendingOutgoingChanges(ctx, change.Repository)
	if err != nil {
		return false, err
	}
	if slices.ContainsFunc(pending, func(outgoing store.OutgoingChange) bool {
		return outgoing.Field == triageField && outgoing.Number.Int64 == change.Number
	}) {
		return true, nil
	}
	events, err := repository.IssueEvents(ctx, change.Number)
	if github.NotFound(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return slices.ContainsFunc(events, func(event *gh.IssueEvent) bool {
		return event.GetID() > id && isTriageEvent(event) && strings.EqualFold(event.GetActor().GetLogin(), app)
	}), nil
}

// sendTriage writes the label mobius:triage to the issue when GitHub differs from issues.triage, and then copies the
// label to the labels of the row. A send that changes nothing leaves the labels of the row. An issue with no row has no
// triage.
func (e *Engine) sendTriage(ctx context.Context, repository github.Repository, change store.OutgoingChange) (bool, error) {
	number := change.Number.Int64
	triage, err := e.queries.GetIssueTriage(ctx, store.GetIssueTriageParams{Repository: change.Repository, Number: number})
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return false, err
	}
	issue, err := repository.Issue(ctx, number)
	if err != nil {
		return e.failed(ctx, repository, change, err)
	}
	if issue == nil {
		return false, e.refuse(ctx, change)
	}
	if pending, err := e.sendLabel(ctx, repository, change, issue, triageLabel, triage); pending || err != nil {
		return pending, err
	}
	if hasLabel(issue, triageLabel) == triage {
		return false, nil
	}
	sent, err := e.queries.GetOutgoingChange(ctx, change.ID)
	if err != nil || sent.Status != "sent" {
		return false, err
	}
	if triage {
		return false, e.changeCopiedLabels(ctx, change.Repository, number, []string{triageLabel}, nil)
	}
	return false, e.changeCopiedLabels(ctx, change.Repository, number, nil, []string{triageLabel})
}
