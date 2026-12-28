package engine_test

import (
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
)

const leadHolds = "[[prompts]]\nwhen = \"Hold #41\"\ncall = { tool = \"hold_approval\", arguments = { repository = \"owner/shop\", n = 41, hold = true } }\n\n"

func TestAHeldTaskGivesTheLeadReadyForApprovalAndNoApproval(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := reviewedHeadServer(t, fake, leadHolds+leadStarts, 100*time.Millisecond)
	server.WaitForFirstPoll(t, shop)
	sendChat(t, server, leadChat, "Hold #41")
	testkit.WaitFor(t, func() bool {
		var held int
		return server.DB.QueryRow("SELECT hold_approval FROM issues WHERE number = 41").Scan(&held) == nil && held == 1
	})
	fake.AddLabel(shop, 41, "mobius:ready", "owner")

	waitForLeadPrompt(t, server, readyForApprovalMarker)
	testkit.WaitFor(t, func() bool { return taskState(t, server) == "approval" })
	for _, event := range leadEvents(t, server) {
		if event.Kind == "auto_approved" {
			t.Errorf("auto_approved event for a held task: %q", event.Payload)
		}
	}
	if got := approvedHead(t, server); got != "" {
		t.Errorf("approved_head = %q, want none", got)
	}
}
