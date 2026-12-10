package engine_test

import (
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
)

func TestARetriedCreateKeepsOneRowWhenACopyAddedARowForTheIssueBeforeTheRetry(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	addWorkstream(fake)
	fake.AddIssue(shop, 40, "Plan schema")
	script := "[[prompts]]\nwhen = \"Plan the work.\"\ncall = { tool = \"create_issue\", arguments = { repository = \"owner/shop\", title = \"Add plan prices\", body = \"Plans have a price.\", parent = \"owner/shop#41\", blocked_by = [\"owner/shop#40\"] } }\n\n" + seenScript
	server, _ := connect(t, fake, script)
	created, release := fake.HoldIssueCreateAnswer()
	agent := start(t, server, leadSpec(t))
	prompted := make(chan error, 1)
	go func() { prompted <- agent.Prompt(t.Context(), "Plan the work.", nil) }()
	<-created
	fake.AddLabel(shop, 42, "mobius:triage", "owner")
	testkit.WaitFor(t, func() bool {
		return countRows(t, server, "SELECT count(*) FROM issues WHERE repository = ? AND number = 42 AND workstream IS NULL", shop) == 1
	})
	release()
	if err := <-prompted; err != nil {
		t.Fatal(err)
	}
	if err := agent.End(t.Context(), "done"); err != nil {
		t.Fatal(err)
	}

	testkit.WaitFor(t, func() bool {
		return countRows(t, server, "SELECT count(*) FROM outgoing_changes WHERE field = 'create' AND status = 'sent'") == 1
	})
	waitForPolls(t, fake)
	if got := countRows(t, server, "SELECT count(*) FROM issues WHERE repository = ? AND number = 42", shop); got != 1 {
		t.Fatalf("rows with the number = %d", got)
	}
	const withCreateData = `SELECT count(*) FROM issues i
		JOIN workstreams w ON w.id = i.workstream AND w.repository = ? AND w.number = 12
		JOIN issues p ON p.id = i.parent AND p.number = 41
		JOIN blockers b ON b.issue = i.id
		JOIN issues bi ON bi.id = b.blocker AND bi.number = 40
		WHERE i.repository = ? AND i.number = 42 AND i.title = 'Add plan prices' AND json_extract(i.metadata, '$.github.id') > 0`
	if got := countRows(t, server, withCreateData, shop, shop); got != 1 {
		t.Errorf("rows with the Workstream, the parent and the blocker of the create = %d", got)
	}
	if got := countRows(t, server, "SELECT count(*) FROM issues WHERE repository = ? AND number IS NULL", shop); got != 0 {
		t.Errorf("rows with no number = %d", got)
	}
	waitForPolls(t, fake)
	if got := countCreates(fake.Requests()); got != 1 {
		t.Errorf("creates = %d", got)
	}
}

func TestADatabaseErrorOfTheSendOfAChangeDoesNotStopTheChecksOfAnotherTask(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	create := "[[prompts]]\nwhen = \"Plan the work.\"\ncall = { tool = \"create_issue\", arguments = { repository = \"owner/shop\", title = \"Add plan prices\", body = \"\", parent = \"owner/shop#12\", blocked_by = [] } }\n\n"
	server, _ := connectTask(t, fake, create+leadStarts, commits, longGrace)
	sha := checksHead(t, server, fake)
	id := fake.AddCheckRun(shop, checkRun("build", sha, "in_progress", ""))
	if _, err := server.DB.Exec("CREATE TRIGGER number_fails BEFORE UPDATE OF number ON issues BEGIN SELECT RAISE(ABORT, 'database error'); END"); err != nil {
		t.Fatal(err)
	}
	run(t, server, leadSpec(t), "Plan the work.")
	testkit.WaitFor(t, func() bool { return countCreates(fake.Requests()) == 1 })

	fake.SetCheckRunStatus(id, "completed", "success")

	waitForReadyEvents(t, fake, server, 1)
	if state := taskState(t, server); state != "approval" {
		t.Errorf("state = %s", state)
	}
	if got := countRows(t, server, "SELECT count(*) FROM outgoing_changes WHERE field = 'create' AND status = 'pending'"); got != 1 {
		t.Errorf("pending creates = %d", got)
	}
	waitForPolls(t, fake)
	if got := countCreates(fake.Requests()); got != 1 {
		t.Errorf("creates = %d", got)
	}
}
