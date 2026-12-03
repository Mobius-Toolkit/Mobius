package engine_test

import (
	"fmt"
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

const foreignRepository = "other/thing"

var messageLeadRoles = []struct {
	name string
	// call starts a session of the role. It gives the session whose first call is message_lead.
	call func(t *testing.T, server *testserver.Server, fake *testkit.FakeGitHub) int64
}{
	{"Coordinator", func(t *testing.T, server *testserver.Server, _ *testkit.FakeGitHub) int64 {
		return run(t, server, coordinatorSpec(t), "Send.")
	}},
	{"Lead", func(t *testing.T, server *testserver.Server, _ *testkit.FakeGitHub) int64 {
		return run(t, server, leadSpec(t), "Send.")
	}},
	{"Triager", func(t *testing.T, server *testserver.Server, fake *testkit.FakeGitHub) int64 {
		fake.CreateIssue(shop, 80, "Add refunds", "Refund each order.", "owner")
		return waitForChatSession(t, server, issueTriagers, engine.TriagerRole, func(session store.Session) bool { return session.EndedAt.Valid }).ID
	}},
}

func messageLeadScript(number int) string {
	return approvalSeen + callMessageLead("Send.", number, "Create the task issues.") +
		fmt.Sprintf("[[prompts]]\nwhen = %q\ncall = { tool = \"message_lead\", arguments = { workstream = %d, text = \"Create the task issues.\" } }\n\n", "# Issue\n\nowner/shop#80 ", number) +
		seenScript
}

func waitForOpenWorkstream(t *testing.T, server *testserver.Server, repository string, number int64, open bool) {
	t.Helper()
	testkit.WaitFor(t, func() bool {
		var count int
		if err := server.DB.QueryRow("SELECT count(*) FROM workstreams WHERE repository = ? AND number = ? AND state = 'open'", repository, number).Scan(&count); err != nil {
			t.Fatal(err)
		}
		return (count == 1) == open
	})
}

func TestMessageLeadHoldsAnActionForAnOpenWorkstreamOfTheResolvedRepository(t *testing.T) {
	for _, role := range messageLeadRoles {
		t.Run(role.name, func(t *testing.T) {
			t.Parallel()
			fake := testkit.NewFakeGitHub(t)
			addBilling(fake)
			server, _ := connect(t, fake, messageLeadScript(20))
			waitForBilling(t, server)

			session := role.call(t, server, fake)

			calls := mcpCalls(t, server, session)
			if len(calls) != 1 || calls[0]["error"] != nil {
				t.Fatalf("calls = %v", calls)
			}
			if rows := waitForActions(t, server, 1); rows[0].State != "pending" {
				t.Errorf("rows = %+v", rows)
			}
			items := itemsOf(t, server, "approval")
			if len(items) != 1 || items[0].Title != "Message to the Lead of #20 Billing" {
				t.Errorf("items = %+v", items)
			}
		})
	}
}

func TestMessageLeadRefusesANumberThatIsNotAnOpenWorkstreamOfTheResolvedRepository(t *testing.T) {
	cases := []struct {
		name   string
		number int64
		setup  func(t *testing.T, server *testserver.Server, fake *testkit.FakeGitHub)
	}{
		{"a Workstream of another organization", 726, func(t *testing.T, server *testserver.Server, fake *testkit.FakeGitHub) {
			waitForOpenWorkstream(t, server, foreignRepository, 726, true)
		}},
		{"a closed Workstream", 20, func(t *testing.T, server *testserver.Server, fake *testkit.FakeGitHub) {
			waitForBilling(t, server)
			fake.CloseIssue(shop, 20)
			waitForOpenWorkstream(t, server, shop, 20, false)
		}},
		{"a number with no Workstream", 99, func(*testing.T, *testserver.Server, *testkit.FakeGitHub) {}},
	}
	for _, role := range messageLeadRoles {
		for _, c := range cases {
			t.Run(role.name+" with "+c.name, func(t *testing.T) {
				t.Parallel()
				fake := testkit.NewFakeGitHub(t)
				addBilling(fake)
				fake.AddRepository(foreignRepository)
				fake.AddIssue(foreignRepository, 726, "Directory")
				fake.AddLabel(foreignRepository, 726, "mobius:workstream", "owner")
				server, _ := connect(t, fake, messageLeadScript(int(c.number)))
				c.setup(t, server, fake)

				session := role.call(t, server, fake)

				want := fmt.Sprintf("#%d is not an open Workstream of owner/shop.", c.number)
				calls := mcpCalls(t, server, session)
				if len(calls) != 1 || calls[0]["error"] != want {
					t.Fatalf("calls = %v, want the error %q", calls, want)
				}
				if rows := actionRows(t, server); len(rows) != 0 {
					t.Errorf("rows = %+v", rows)
				}
				if items := itemsOf(t, server, "approval"); len(items) != 0 {
					t.Errorf("items = %+v", items)
				}
				if events := leadEvents(t, server); strings.Contains(fmt.Sprint(events), "approved by the Owner") {
					t.Errorf("events = %v", events)
				}
			})
		}
	}
}
