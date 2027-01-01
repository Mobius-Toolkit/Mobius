package api

import (
	"context"
	"net/http"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// InboxItem is an item of the Inbox of the Owner.
type InboxItem struct {
	// ID increases with each new item
	ID int64 `gork:"id"`
	// Kind tells what the item is about: question for a question of the Lead on an issue, Lead failed for a message
	// that the Lead did not take, ready for review for a pull request of a task, stopped for a task that a person must
	// continue (a stale pull request or a session that Mobius stopped after its hangs), lost for a task that Mobius lost,
	// and full disk for a local check that waits for free disk space, and approval for a tool call of an agent that waits
	// for the approval of the Owner, and todo for a deployment need of a pull request, and access check for a Harness that
	// has no access to the model of a Role, and tool upgrade for an automatic upgrade of an npm package of a Harness that
	// failed, and missing maintenance for an organization with no Maintenance Workstream, and missing skills for an
	// organization with no Skills Workstream
	Kind string `gork:"kind" validate:"oneof=question 'Lead failed' 'ready for review' stopped lost 'full disk' approval todo 'access check' 'tool upgrade' 'owner action' 'missing maintenance' 'missing skills'"`
	// Organization is the owner of the repository
	Organization string `gork:"organization"`
	// Repository is the repository as "owner/name"
	Repository string `gork:"repository"`
	// WorkstreamRepository is the repository of the Workstream issue as "owner/name". It differs from Repository for a task whose Workstream is in another repository
	WorkstreamRepository string `gork:"workstreamRepository"`
	// Workstream is the number of the Workstream issue, or 0 for an issue with no Workstream
	Workstream int64 `gork:"workstream"`
	// Issue is the number of the issue of the item
	Issue int64 `gork:"issue"`
	// Title is the title of the issue, or empty
	Title string `gork:"title"`
	// Reason is the short reason of the item
	Reason string `gork:"reason"`
	// Text is the full text of the item
	Text string `gork:"text"`
	// Link is the GitHub URL of the issue, or empty
	Link string `gork:"link"`
	// PullRequest is the number of the pull request of the item, or 0
	PullRequest int64 `gork:"pullRequest"`
	// PullRequestURL is the GitHub URL of the pull request, or empty
	PullRequestURL string `gork:"pullRequestUrl"`
	// ReportURL is the GitHub URL of the approval report, or empty
	ReportURL string `gork:"reportUrl"`
	// Time is the time of the item
	Time time.Time `gork:"time"`
	// DismissedAt is the time when the Owner dismissed the item, or null
	DismissedAt *time.Time `gork:"dismissedAt"`
	// Merging is true after the Owner sent the approval of the pull request, until GitHub refuses the merge
	Merging bool `gork:"merging"`
	// MergeRefusal is the reason of the last refusal of GitHub to merge the pull request, or empty
	MergeRefusal string `gork:"mergeRefusal"`
	// Questions are the questions with options of a question item, or an empty list
	Questions []Question `gork:"questions"`
	// Answer is the answer of the Owner to a question item, or empty
	Answer string `gork:"answer"`
	// Withdrawn is true when the agent withdrew the question item
	Withdrawn bool `gork:"withdrawn"`
	// Action is the action of an approval item, or null for another item
	Action *PendingAction `gork:"action"`
	// Todo is the deployment need of a todo item, or null for another item
	Todo *Todo `gork:"todo"`
	// BlockingTodos are the IDs of the open todo Inbox items whose todo blocks the merge of the pull request of a ready for review item, oldest first. It is an empty list for another item
	BlockingTodos []int64 `gork:"blockingTodos"`
	// MergeQueuePlace is the place of the task in the merge queue of its repository, from 1, or null when the task is not in the queue. It is null for each kind other than ready for review
	MergeQueuePlace *int64 `gork:"mergeQueuePlace"`
	// MergeQueueSize is the number of tasks in the merge queue of that repository, or 0 when mergeQueuePlace is null
	MergeQueueSize int64 `gork:"mergeQueueSize"`
}

// Todo is the deployment need of a todo Inbox item.
type Todo struct {
	// Kind is the kind of the need: env_var, config, secret or manual_step
	Kind string `gork:"kind"`
	// Name is the name of the need, for example the name of the env var
	Name string `gork:"name"`
	// Path is the file that adds the need
	Path string `gork:"path"`
	// Line is the line of the file that adds the need
	Line int64 `gork:"line"`
	// Reason tells why the deployment needs it
	Reason string `gork:"reason"`
	// Mandatory is true when the deployment fails or the application does not start without it
	Mandatory bool `gork:"mandatory"`
	// Note is the note of the Owner when the todo is done, or empty
	Note string `gork:"note"`
	// Dismissable is true when the Owner can dismiss the todo: it is open and its need is optional
	Dismissable bool `gork:"dismissable"`
	// AfterMerge is true when a person can do the step only after the merge, so the todo does not block the merge
	AfterMerge bool `gork:"afterMerge"`
}

// Question is a question of the Lead with its options.
type Question struct {
	// Text is the question
	Text string `gork:"text"`
	// Multiple is true when the Owner can select more than one option
	Multiple bool `gork:"multiple"`
	// Options are the options of the question
	Options []QuestionOption `gork:"options"`
}

// QuestionOption is an option of a Question.
type QuestionOption struct {
	// Title is the short answer
	Title string `gork:"title"`
	// Details is the explanation of the option, or empty
	Details string `gork:"details"`
}

// inboxItemOf formats the Inbox item in the Bun server program, which reads its row.
func (h *handlers) inboxItemOf(ctx context.Context, item store.InboxItem) (InboxItem, error) {
	var found InboxItem
	err := h.engine.CallBun(ctx, http.MethodPost, "/internal/inbox/format", map[string]any{"id": item.ID}, &found)
	return found, err
}
