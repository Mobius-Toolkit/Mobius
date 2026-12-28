package engine_test

import (
	"net/http"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
)

const (
	leadRestarts       = "[[prompts]]\nwhen = \"Start #41 again\"\n" + startImplementer
	stoppedRefusalText = "error: The task of #41 is stopped. Wait for a Start of the Owner. Call mark_ready only when the Owner asks for it."
)

func TestAnOwnerStopAddsOneOwnerStoppedEventAndStartImplementerRefusesTheStoppedTask(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectTask(t, fake, leadSees+leadRestarts, commits, noChange)
	fake.AddLabel(shop, 41, "mobius:ready", "owner")
	waitForState(t, server, 41, "dispatched")

	if status, body := send(t, server, http.MethodPost, "/api/repositories/owner/shop/issues/41/stop", ""); status != http.StatusOK {
		t.Fatalf("status = %d: %s", status, body)
	}
	sendChat(t, server, leadChat, "Start #41 again")

	waitForChat(t, server, leadChat, "Lead", stoppedRefusalText)
	var stopped int
	for _, event := range leadEvents(t, server) {
		if event.Kind == "owner_stopped" {
			stopped++
		}
	}
	if stopped != 1 {
		t.Errorf("owner_stopped events = %d", stopped)
	}
}
