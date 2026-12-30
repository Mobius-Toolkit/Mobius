package engine

import (
	"context"
	"net/http"

	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// stopNotice tells the Owner why a task stopped and what to do next.
type stopNotice struct {
	// reason is the short reason of the Inbox item.
	reason string
	// text is the reason text. The comment and the Inbox item both hold it, so the repository can be public: it has no
	// local path, except the file path of a failed local check when the check run also has it. Put in it only output that
	// the repository already shows, such as the output of the local check.
	text string
	// output is the extra text, such as the error output and the local path. Only the Inbox item holds it.
	output string
	// next is the next action of the Owner.
	next string
	// checkTitle and checkSummary complete the open Mobius check of the head as failure. An empty checkTitle leaves the
	// check as it is.
	checkTitle, checkSummary string
	// createCheck makes a failed Mobius check on a head that has no Mobius check. Else such a head stays as it is.
	createCheck bool
	// leadKind is the kind of the Lead event. An empty leadKind means "stop".
	leadKind string
}

// storeStopNotice gives the record of a stop notice that is not delivered yet. leadText is the text of the stop event of
// the Lead. A notice with no text gives the Lead an event only.
func storeStopNotice(task store.Task, title, leadText string, notice stopNotice) store.AddStopNoticeParams {
	leadKind := notice.leadKind
	if leadKind == "" {
		leadKind = "stop"
	}
	return store.AddStopNoticeParams{
		Task:         task.ID,
		Title:        title,
		Reason:       notice.reason,
		Text:         notice.text,
		Output:       notice.output,
		Next:         notice.next,
		LeadKind:     leadKind,
		LeadText:     leadText,
		CheckTitle:   notice.checkTitle,
		CheckSummary: notice.checkSummary,
		CheckCreate:  notice.createCheck,
		CreatedAt:    now(),
	}
}

// sendStopNotices asks the Bun server program to deliver the stop notices of the repository that an earlier step stored.
// The caller of handToHuman gives the id of its task. Then only the notice of that task is sent. The poll gives 0, and
// each notice of the repository whose task is in needs_human is sent.
func (e *Engine) sendStopNotices(ctx context.Context, name string, task int64) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/stop-notices/send", map[string]any{"repository": name, "task": task}, nil)
}
