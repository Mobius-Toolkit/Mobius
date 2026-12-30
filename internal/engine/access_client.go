package engine

import (
	"context"
	"net/http"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// accessHold gives the wait of a session with binding, or the zero queueWait when the access check of its key passed.
func (e *Engine) accessHold(ctx context.Context, binding config.RoleBinding) (queueWait, error) {
	request := struct {
		Harness string `json:"harness"`
		Model   string `json:"model"`
		Effort  string `json:"effort"`
	}{string(binding.Harness), binding.Model, binding.Effort}
	var answer struct {
		Hold *SlotWait `json:"hold"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/access/hold", request, &answer); err != nil {
		return queueWait{}, err
	}
	if answer.Hold == nil {
		return queueWait{}, nil
	}
	return queueWait{Wait(answer.Hold.Kind), answer.Hold.Reason}, nil
}

// checkChange runs the access check of next on the Bun server program when its key differs from the key of current. It
// refuses a failed check.
func (e *Engine) checkChange(ctx context.Context, current, next config.RoleBinding) error {
	request := map[string]BindingSpec{"current": specOf(current), "next": specOf(next)}
	var answer struct {
		Refused string `json:"refused"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/access/check", request, &answer); err != nil {
		return err
	}
	if answer.Refused != "" {
		return refuse("%s", answer.Refused)
	}
	return nil
}

// Now gives the time of the engine that the retry of a failed access key counts from.
func (e *Engine) Now() time.Time {
	return e.timeNow()
}

// OpenInboxItemSpec is the JSON form of an open Inbox item in the routes between the Go host and the Bun server program.
type OpenInboxItemSpec struct {
	ID           int64  `json:"id"`
	Organization string `json:"organization"`
	Title        string `json:"title"`
}

// OpenInboxItems gives the Inbox items of kind that the Owner did not dismiss, the oldest first.
func (e *Engine) OpenInboxItems(ctx context.Context, kind string) ([]OpenInboxItemSpec, error) {
	items, err := e.Inbox(ctx)
	if err != nil {
		return nil, err
	}
	open := []OpenInboxItemSpec{}
	for _, item := range items {
		if item.Kind == kind {
			open = append(open, OpenInboxItemSpec{item.ID, item.Organization, item.Title})
		}
	}
	return open, nil
}

// AddAccessInboxItem adds an Inbox item of the access check.
func (e *Engine) AddAccessInboxItem(ctx context.Context, organization, title, reason, text, link string) error {
	return e.addInboxItem(ctx, store.AddInboxItemParams{
		Kind:         accessCheckKind,
		Organization: organization,
		Title:        title,
		Reason:       reason,
		Text:         text,
		Link:         link,
	})
}
