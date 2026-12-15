package engine_test

import (
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/store"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

// leadCloses is a Lead that calls close_todo for the message "Close <name>".
func leadCloses(name string, todo int, action, note string) string {
	return fmt.Sprintf("[[prompts]]\nwhen = \"Close %s\"\ncall = { tool = \"close_todo\", arguments = { todo = %d, action = \"%s\", note = \"%s\" } }\n\n", name, todo, action, note)
}

func openTodoItems(t *testing.T, server *testserver.Server) int {
	t.Helper()
	return len(itemsOf(t, server, "todo"))
}

func TestTheLeadMarksAMandatoryTodoAsDoneWithANoteAndMobiusMerges(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := approvableWith(t, fake, "merge", true, mandatoryNeed+leadCloses("done", 1, "done", "Checked the secret in prod."))
	running := fake.AddCheckRun(shop, checkRun("CI", head(t, fake, "mobius/41"), "in_progress", ""))
	sendChat(t, server, leadChat, "Approve #41")
	waitForChat(t, server, leadChat, "Lead", blockedText)
	todo := waitForItem(t, server, "todo")

	sendChat(t, server, leadChat, "Close done")

	waitForChat(t, server, leadChat, "Lead", "Closed the todo 1. No todo of the Workstream is open.")
	rows := todoRows(t, server)
	if len(rows) != 1 || rows[0].Note != "Checked the secret in prod." || !rows[0].DoneAt.Valid || rows[0].DismissedAt.Valid || rows[0].InboxItem != todo.ID {
		t.Errorf("rows = %+v", rows)
	}
	if openTodoItems(t, server) != 0 {
		t.Errorf("todo items = %+v", itemsOf(t, server, "todo"))
	}
	if want := todosSectionOf("- [x] PLAN_API_KEY (mandatory, done)"); !strings.Contains(pullBody(fake), want) {
		t.Errorf("body = %q", pullBody(fake))
	}
	testkit.WaitFor(t, func() bool {
		return slices.Contains(records(t, server, leadChat), `The Lead marked the todo "PLAN_API_KEY" of PR #42 Add plan model as done: Checked the secret in prod.`)
	})
	testkit.WaitFor(t, func() bool {
		items := itemsOf(t, server, "ready for review")
		return len(items) == 1 && items[0].Merging && items[0].MergeRefusal == ""
	})
	if approvals(fake) != 1 || autoMerge(t, server) != 1 || draft(fake) {
		t.Errorf("approvals = %d, draft = %v", approvals(fake), draft(fake))
	}
	fake.SetCheckRunStatus(running, "completed", "success")
	testkit.WaitFor(t, func() bool { return taskState(t, server) == "" })
	if calls := fake.MergeCalls(); calls != 1 {
		t.Errorf("merge calls = %d", calls)
	}
}

func TestTheLeadDismissesAnOptionalTodoWithANote(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := approvableWith(t, fake, "off", true, optionalNeed+leadCloses("dismiss", 1, "dismiss", "The code has a default."))
	sendChat(t, server, leadChat, "Approve #41")
	waitForItem(t, server, "todo")

	sendChat(t, server, leadChat, "Close dismiss")

	waitForChat(t, server, leadChat, "Lead", "Closed the todo 1. No todo of the Workstream is open.")
	rows := todoRows(t, server)
	if len(rows) != 1 || rows[0].Note != "The code has a default." || !rows[0].DismissedAt.Valid || rows[0].DoneAt.Valid {
		t.Errorf("rows = %+v", rows)
	}
	if openTodoItems(t, server) != 0 {
		t.Errorf("todo items = %+v", itemsOf(t, server, "todo"))
	}
	waitForRecords(t, server, leadChat, "You set the Autopilot level to Off.", `The Lead dismissed the todo "plan.currency" of PR #42 Add plan model: The code has a default.`)
}

func TestTheLeadCannotCloseATodoThatTheRulesRefuse(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	script := twoNeeds + leadCloses("mandatory", 1, "dismiss", "Not needed.") + leadCloses("unknown", 99, "done", "Checked.") +
		leadCloses("other", 3, "done", "Checked.") + leadCloses("closed", 2, "done", "Checked.")
	server := approvableWith(t, fake, "off", true, script)
	sendChat(t, server, leadChat, "Approve #41")
	todos := todoItemsByTitle(t, server, 2)
	queries := store.New(server.DB)
	other, err := queries.AddInboxItem(t.Context(), store.AddInboxItemParams{
		Kind: "todo", Organization: "owner", Repository: shop, WorkstreamRepository: shop, Workstream: 99, Issue: 41,
		Title: "other.key", Reason: "optional · Other", Text: "config: other.key", Link: "https://github.com/owner/shop/issues/41", PullRequest: 42, Time: "2027-01-01T00:00:00Z",
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := queries.AddDeploymentTodo(t.Context(), store.AddDeploymentTodoParams{
		Task: liveTaskOf(t, server, 41).ID, InboxItem: other.ID, Kind: "config", Name: "other.key", Path: "plan.txt", Line: 4, Reason: "Other.",
	}); err != nil {
		t.Fatal(err)
	}
	if status, body := dismissItem(t, server, todos["plan.currency"].ID); status != http.StatusOK {
		t.Fatalf("status = %d: %s", status, body)
	}

	for message, want := range map[string]string{
		"Close mandatory": "error: A mandatory todo cannot be dismissed. Mark it as done.",
		"Close unknown":   "error: No todo has the ID 99.",
		"Close other":     "error: The todo 3 is not a todo of this Workstream.",
		"Close closed":    "error: The todo 2 is closed.",
	} {
		sendChat(t, server, leadChat, message)
		waitForChat(t, server, leadChat, "Lead", want)
	}

	rows := todoRows(t, server)
	if len(rows) != 3 || rows[0].Note != "" || rows[0].DoneAt.Valid || rows[0].DismissedAt.Valid || rows[1].Note != "" || rows[1].DoneAt.Valid || rows[2].Note != "" || rows[2].DoneAt.Valid {
		t.Errorf("rows = %+v", rows)
	}
	if items := itemsOf(t, server, "todo"); len(items) != 2 {
		t.Errorf("todo items = %+v", items)
	}
	waitForRecords(t, server, leadChat, "You set the Autopilot level to Off.", `You dismissed the todo "plan.currency" of PR #42 Add plan model.`)
}

func TestTheCloseOfTheLastTodoByTheLeadAddsNoTodosClosedEvent(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := approvableWith(t, fake, "off", true, mandatoryNeed+leadCloses("done", 1, "done", "Checked."))
	sendChat(t, server, leadChat, "Approve #41")
	waitForItem(t, server, "todo")
	fake.CloseIssue(shop, 41)
	testkit.WaitFor(t, func() bool { return workstreams(t, server)[0].AllTasksClosed })

	sendChat(t, server, leadChat, "Close done")

	waitForChat(t, server, leadChat, "Lead", "Closed the todo 1. No todo of the Workstream is open.")
	if events := todosClosedEvents(t, server); len(events) != 0 {
		t.Errorf("events = %q", events)
	}
}
