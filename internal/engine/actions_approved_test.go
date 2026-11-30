package engine_test

import (
	"fmt"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
)

// keepsApproved gives the result part for an earlier action that the Owner approved, with the title of its tray row.
func keepsApproved(title string) string {
	return fmt.Sprintf(` The earlier action "%s" is already approved, so this action does not replace it.`, title)
}

// secondCallAfterApproval calls message_lead for workstream 12, approves the action, and then calls message_lead for
// workstream second. It gives the rows of the two actions and the results of the two calls.
func secondCallAfterApproval(t *testing.T, second int) ([]actionRow, []string) {
	t.Helper()
	fake := testkit.NewFakeGitHub(t)
	addBilling(fake)
	server, _ := connect(t, fake, approvalSeen+callMessageLead("Send 1.", 12, "First text.")+callMessageLead("Send 2.", second, "Second text.")+seenScript)
	agent := start(t, server, coordinatorSpec(t))
	if err := agent.Prompt(t.Context(), "Send 1.", nil); err != nil {
		t.Fatal(err)
	}
	decided(t, server, waitForActions(t, server, 1)[0].ID, "approve", "")
	testkit.WaitFor(t, func() bool { return len(approvalPrompts(t, server)) == 1 })
	if err := agent.Prompt(t.Context(), "Send 2.", nil); err != nil {
		t.Fatal(err)
	}
	if err := agent.End(t.Context(), "done"); err != nil {
		t.Fatal(err)
	}
	rows := waitForActions(t, server, 2)
	var results []string
	for _, call := range mcpCalls(t, server, agent.ID()) {
		results = append(results, call["result"].(string))
	}
	return rows, results
}

func TestASecondCallOfMessageLeadAfterTheApprovalKeepsBothActionsAndTheResultNamesTheApprovedAction(t *testing.T) {
	t.Parallel()

	rows, results := secondCallAfterApproval(t, 12)

	if rows[0].State != "done" || rows[1].State != "pending" {
		t.Errorf("rows = %+v", rows)
	}
	title := "Message to the Lead of #12 Integrate loyalty plans"
	if len(results) != 2 || results[1] != actionWaitsText(title, rows[1].InboxItem.Int64)+keepsApproved(title) {
		t.Errorf("results = %q", results)
	}
}

func TestASecondCallOfMessageLeadToAnotherWorkstreamAfterTheApprovalGivesNoNote(t *testing.T) {
	t.Parallel()

	rows, results := secondCallAfterApproval(t, 20)

	if rows[0].State != "done" || rows[1].State != "pending" {
		t.Errorf("rows = %+v", rows)
	}
	if len(results) != 2 || results[1] != actionWaitsText("Message to the Lead of #20 Billing", rows[1].InboxItem.Int64) {
		t.Errorf("results = %q", results)
	}
}
