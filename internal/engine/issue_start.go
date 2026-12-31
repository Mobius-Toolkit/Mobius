package engine

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
	gh "github.com/google/go-github/v93/github"
)

const readyUpgradeEndpoint = "ready_upgrade"

type startMetadata struct {
	Label   string `json:"label"`
	Upgrade bool   `json:"upgrade,omitempty"`
}

// requestStart sets the Start of the issue number in the Bun server program. It gives false when the issue has no row
// and GitHub does not give it or gives it closed.
func (e *Engine) requestStart(ctx context.Context, repository github.Repository, number int64, by string) (bool, error) {
	var answer struct {
		Started bool `json:"started"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/issues/request-start", map[string]any{"repository": repository.FullName, "number": number, "by": by}, &answer)
	return answer.Started, err
}

// clearStart clears the Start of the issue number in the Bun server program.
func (e *Engine) clearStart(ctx context.Context, repositoryName string, number int64) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/issues/clear-start", map[string]any{"repository": repositoryName, "number": number}, nil)
}

// upgradeReadyStarts asks the Bun server program to convert the open issues with mobius:ready into incoming start
// changes, one time on the first poll of a repository or after an upgrade.
func (e *Engine) upgradeReadyStarts(ctx context.Context, repository github.Repository) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/issues/upgrade-ready-starts", map[string]any{"repository": repository.FullName, "copied": e.copied[repository.FullName]}, nil)
}

func isStartEvent(event *gh.IssueEvent) bool {
	field, _, ok := eventField(event)
	return ok && field == startField
}

// applyStartChange requests a Start for an add of mobius:ready by a trusted user, and adds an outgoing change that
// removes mobius:ready as an own write. An upgrade event also accepts the Mobius App, because an open mobius:ready
// from before the upgrade can have the App as its actor. A removal of mobius:ready changes nothing. After the stored Start of
// a trusted person and the write back, it adds the Record "@actor started #N" for the chat of the issue.
func (e *Engine) applyStartChange(ctx context.Context, repository github.Repository, change store.IncomingChange) error {
	if change.Change != labeledChange {
		return nil
	}
	repository = e.changeRepository(change.Repository, repository)
	var meta startMetadata
	if err := json.Unmarshal([]byte(change.Metadata), &meta); err != nil {
		return err
	}
	person := e.trustedUser(change.Actor)
	trusted := person
	if meta.Upgrade {
		var err error
		if trusted, err = e.TrustedAuthor(ctx, repository.AppSlug, change.Actor); err != nil {
			return err
		}
	}
	started := false
	if trusted {
		var err error
		if started, err = e.requestStart(ctx, repository, change.Number, change.Actor); err != nil {
			return err
		}
	}
	if err := e.writeBack(ctx, repository, change); err != nil || !person || !started {
		return err
	}
	e.AddRecord(ctx, e.issueRecord(ctx, repository, change.Number, "@"+change.Actor+" started"))
	return nil
}

// sendStart removes the label mobius:ready from the issue as an own write, and drops it from the copied labels of the
// row.
func (e *Engine) sendStart(ctx context.Context, repository github.Repository, change store.OutgoingChange) (bool, error) {
	number := change.Number.Int64
	issue, err := repository.Issue(ctx, number)
	if err != nil {
		return e.failed(ctx, repository, change, err)
	}
	if issue == nil {
		return false, e.refuse(ctx, change)
	}
	if pending, err := e.sendLabel(ctx, repository, change, issue, readyLabel, false); pending || err != nil {
		return pending, err
	}
	if !hasLabel(issue, readyLabel) {
		return false, nil
	}
	sent, err := e.queries.GetOutgoingChange(ctx, change.ID)
	if err != nil || sent.Status != "sent" {
		return false, err
	}
	return false, e.changeCopiedLabels(ctx, change.Repository, number, nil, []string{readyLabel})
}
