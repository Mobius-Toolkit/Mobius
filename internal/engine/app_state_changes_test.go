package engine_test

import (
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
)

func TestACloseAndAReopenOfATaskIssueByTheAppWithNoOwnWriteChangeTheRow(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	addWorkstream(fake)
	server := startCopied(t, fake)

	fake.CloseIssueBy(shop, 41, appActor)

	testkit.WaitFor(t, func() bool {
		return issueRowOf(t, server, shop, 41).State == "closed" && incomingChanges(t, server, "pending") == 0
	})
	waitForPolls(t, fake)
	if state, _ := fake.State(shop, 41); state != "closed" {
		t.Errorf("state on GitHub = %s, want closed", state)
	}

	fake.ReopenIssueBy(shop, 41, appActor)

	testkit.WaitFor(t, func() bool {
		return issueRowOf(t, server, shop, 41).State == "open" && incomingChanges(t, server, "pending") == 0
	})
	waitForPolls(t, fake)
	if state, _ := fake.State(shop, 41); state != "open" {
		t.Errorf("state on GitHub = %s, want open", state)
	}
}

func TestACloseOfAProjectByTheAppWithNoOwnWriteClosesTheRowAndIsNotWrittenBack(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	addWorkstream(fake)
	fake.AddLabel(shop, 41, "mobius:project", "owner")
	server := startCopied(t, fake)
	if kind := issueRowOf(t, server, shop, 41).Kind; kind != "project" {
		t.Fatalf("kind = %s, want project", kind)
	}

	fake.CloseIssueBy(shop, 41, appActor)

	testkit.WaitFor(t, func() bool {
		return issueRowOf(t, server, shop, 41).State == "closed" && incomingChanges(t, server, "pending") == 0
	})
	waitForPolls(t, fake)
	if state, _ := fake.State(shop, 41); state != "closed" {
		t.Errorf("state on GitHub = %s, want closed", state)
	}
}

func TestACloseOfAProjectByATrustedUserClosesTheRow(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	addWorkstream(fake)
	fake.AddLabel(shop, 41, "mobius:project", "owner")
	server := startCopied(t, fake)

	fake.CloseIssue(shop, 41)

	testkit.WaitFor(t, func() bool {
		return issueRowOf(t, server, shop, 41).State == "closed" && incomingChanges(t, server, "pending") == 0
	})
}

func TestACloseAndAReopenOfAWorkstreamIssueByTheAppWithNoOwnWriteCloseAndReopenTheWorkstream(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	addWorkstream(fake)
	server := startCopied(t, fake)

	fake.CloseIssueBy(shop, 12, appActor)

	testkit.WaitFor(t, func() bool {
		state, reason := fake.State(shop, 41)
		return state == "closed" && reason == "not_planned"
	})
	testkit.WaitFor(t, func() bool {
		state, _, _ := workstreamRow(t, server, 12)
		return state == "closed" && incomingChanges(t, server, "pending") == 0
	})
	waitForPolls(t, fake)
	if state, _ := fake.State(shop, 12); state != "closed" {
		t.Errorf("state on GitHub = %s, want closed", state)
	}

	fake.ReopenIssueBy(shop, 12, appActor)

	testkit.WaitFor(t, func() bool {
		state, _, _ := workstreamRow(t, server, 12)
		return state == "open" && len(eventsOfKind(t, server, "reopen", 12)) == 1 && incomingChanges(t, server, "pending") == 0
	})
	waitForPolls(t, fake)
	if state, _ := fake.State(shop, 12); state != "open" {
		t.Errorf("state on GitHub = %s, want open", state)
	}
}

func TestAReopenOfAWorkstreamIssueWithNoRowByTheAppWithNoOwnWriteAddsTheRow(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddIssue(shop, 12, "Integrate loyalty plans")
	fake.AddLabel(shop, 12, "mobius:workstream", "owner")
	fake.CloseIssue(shop, 12)
	server := startCopied(t, fake)
	if hasWorkstreamRow(t, server, 12) {
		t.Fatal("the closed issue has a Workstream row")
	}

	fake.ReopenIssueBy(shop, 12, appActor)

	testkit.WaitFor(t, func() bool { return hasWorkstreamRow(t, server, 12) })
	if state, _, _ := workstreamRow(t, server, 12); state != "open" {
		t.Errorf("state = %s, want open", state)
	}
}
