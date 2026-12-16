package engine_test

import (
	"database/sql"
	"net/http"
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

const (
	ownerNote          = "pitr test not needed."
	ownerActionHeading = "# Action of the Owner"
	ownerActionText    = ownerActionHeading + "\n\n" + loginAction + "\n\nNote of the Owner: " + ownerNote + "\n\n"
)

func scanText(rows *sql.Rows, text *string) error { return rows.Scan(text) }

// approvedAndMarked runs a task to the state approval and lets the Lead mark loginAction with next review. It gives the
// open owner action Inbox item.
func approvedAndMarked(t *testing.T) (*testserver.Server, inboxItem) {
	t.Helper()
	fake := testkit.NewFakeGitHub(t)
	fake.AddUserCode(testkit.AppID, "user-code", "owner")
	server, _ := connectTask(t, fake, leadMarks+leadStarts, commits, noChange)
	fake.AddLabel(shop, 41, "mobius:ready", "owner")
	testkit.WaitFor(t, func() bool { return taskState(t, server) == "approval" })
	sendChat(t, server, leadChat, "Mark review on #41")
	item := waitForItem(t, server, "owner action")
	testkit.WaitFor(t, func() bool { return taskState(t, server) == "owner_action" })
	return server, item
}

// newReviewerPrompt waits for the Reviewer session after count Reviewer sessions, and gives its prompt.
func newReviewerPrompt(t *testing.T, server *testserver.Server, count int) string {
	t.Helper()
	return testkit.WaitForValue(t, func() (string, bool) {
		sessions := roleSessions(t, server, engine.ReviewerRole)
		if len(sessions) <= count {
			return "", false
		}
		prompts := promptTexts(t, server, sessions[count].ID)
		return strings.Join(prompts, "\n"), len(prompts) > 0
	})
}

func TestDoneOfAnOwnerActionWithNextReviewGivesTheNoteToTheLeadAndToTheNewReviewer(t *testing.T) {
	t.Parallel()
	server, item := approvedAndMarked(t)
	reviewers := len(roleSessions(t, server, engine.ReviewerRole))

	status, body := doneTodo(t, server, item.ID, "  "+ownerNote+"  ")

	if status != http.StatusOK {
		t.Fatalf("status = %d: %s", status, body)
	}
	if prompt := newReviewerPrompt(t, server, reviewers); !strings.Contains(prompt, "\n"+ownerActionText+"# Review threads") {
		t.Errorf("reviewer prompt = %s", prompt)
	}
	waitForLeadPrompt(t, server, ownerNote)
	for _, message := range ownerChatMessages(t, server, leadChat) {
		if message.Author == "Owner" && strings.Contains(message.Text, ownerNote) && message.DisplayOnly {
			t.Errorf("the note is display-only: %+v", message)
		}
	}
	if notes := query(t, server, scanText, "SELECT note FROM owner_actions"); len(notes) != 1 || notes[0] != ownerNote {
		t.Errorf("notes = %q", notes)
	}
}

func TestDoneOfAnOwnerActionWithNextFixRoundGivesTheNoteToTheLeadAndToTheFixRound(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddUserCode(testkit.AppID, "user-code", "owner")
	server, _ := connectTask(t, fake, leadMarks+leadStarts, fixes, longGrace)
	sha := checksHead(t, server, fake)
	sendChat(t, server, leadChat, "Mark fix round on #41")
	item := waitForItem(t, server, "owner action")
	testkit.WaitFor(t, func() bool { return taskState(t, server) == "owner_action" })
	fake.AddCheckRun(shop, checkRun("build", sha, "completed", "failure"))
	waitForPolls(t, fake)

	status, body := doneTodo(t, server, item.ID, ownerNote)

	if status != http.StatusOK {
		t.Fatalf("status = %d: %s", status, body)
	}
	if round := roundPrompt(t, server); !strings.HasPrefix(round, ownerActionText+"# Open items") {
		t.Errorf("round = %s", round)
	}
	waitForLeadPrompt(t, server, ownerNote)
}

func TestDoneOfAnOwnerActionWithNextImplementerStoresTheNoteAndGivesItToTheLeadOnlyInTheDispatchEvent(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddUserCode(testkit.AppID, "user-code", "owner")
	server, _ := connectTask(t, fake, leadMarks+leadSees, commits, noChange)
	fake.AddLabel(shop, 41, "mobius:ready", "owner")
	testkit.WaitFor(t, func() bool { return eventDelivered(t, server) })
	sendChat(t, server, leadChat, "Mark implementer on #41")
	item := waitForItem(t, server, "owner action")
	testkit.WaitFor(t, func() bool { return taskState(t, server) == "owner_action" })

	status, body := doneTodo(t, server, item.ID, ownerNote)

	if status != http.StatusOK {
		t.Fatalf("status = %d: %s", status, body)
	}
	waitForLeadPrompt(t, server, "\nNote of the Owner: "+ownerNote)
	testkit.WaitFor(t, func() bool { return !chatView(t, server, leadChat).Writing })
	waitForPolls(t, fake)
	var withNote int
	for _, prompt := range leadPrompts(t, server) {
		if strings.Contains(prompt, ownerNote) {
			withNote++
		}
	}
	if withNote != 1 {
		t.Errorf("Lead prompts with the note = %d, want 1", withNote)
	}
	if notes := query(t, server, scanText, "SELECT note FROM owner_actions"); len(notes) != 1 || notes[0] != ownerNote {
		t.Errorf("notes = %q", notes)
	}
}

func TestDoneOfAnOwnerActionWithNoNoteGivesNothingToTheLeadAndNoSectionToTheReviewer(t *testing.T) {
	t.Parallel()
	server, item := approvedAndMarked(t)
	reviewers := len(roleSessions(t, server, engine.ReviewerRole))

	status, body := doneTodo(t, server, item.ID, "  ")

	if status != http.StatusOK {
		t.Fatalf("status = %d: %s", status, body)
	}
	if prompt := newReviewerPrompt(t, server, reviewers); strings.Contains(prompt, ownerActionHeading) {
		t.Errorf("reviewer prompt = %s", prompt)
	}
	testkit.WaitFor(t, func() bool { return !chatView(t, server, leadChat).Writing })
	for _, message := range ownerChatMessages(t, server, leadChat) {
		if message.DisplayOnly || (message.Author == "Owner" && message.Text != "Mark review on #41") {
			t.Errorf("unexpected Owner message = %+v", message)
		}
	}
}
