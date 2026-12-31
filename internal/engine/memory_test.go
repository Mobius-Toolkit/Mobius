package engine_test

import (
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
)

const lesson = "Run make fmt before each commit."

func TestEachRoleGetsTheSameMemorySectionAfterTheRoleInstructions(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	lead := "[[prompts]]\nwhen = \"" + question + "\"\ncall = { tool = \"start_researcher\", arguments = { repository = \"owner/shop\", question = \"" + question + "\" } }\n\n" + leadStarts
	server, dataDir := connectTask(t, fake, lead, commits, noChange)
	testkit.InstallFakeHarness(t, dataDir, "agy_acp_server", options+"[[prompts]]\nreply = [\"Plans store the price in cents.\"]\n")
	fake.CommitFile(shop, ".mobius/roles/implementer.md", "Commit small steps.", "Add the role file")
	fake.CommitFile(shop, ".mobius/roles/researcher.md", "Name each source.", "Add the role file")
	if err := server.SaveMemory(t.Context(), shop, "shared", "owner", "", lesson+"\n"); err != nil {
		t.Fatal(err)
	}

	fake.AddLabel(shop, 41, "mobius:ready", "owner")
	sendChat(t, server, leadChat, question)

	for role, instructions := range map[string]string{"implementer": "Commit small steps.", "researcher": "Name each source."} {
		prompt := testkit.WaitForValue(t, func() (string, bool) {
			sessions := roleSessions(t, server, role)
			if len(sessions) == 0 {
				return "", false
			}
			prompts := promptTexts(t, server, sessions[0].ID)
			return strings.Join(prompts, ""), len(prompts) > 0
		})
		if !strings.Contains(prompt, "# Role instructions\n\n"+instructions+"\n\n# Memory\n\n"+lesson+"\n\n") {
			t.Errorf("%s: %s", role, prompt)
		}
	}
}

func TestAPromptHasNoMemorySectionWhenTheMemoryFileDoesNotExist(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)

	prompt := firstLeadPrompt(t, fake, [2]string{"AGENTS.md", fact})

	if strings.Contains(prompt, "# Memory") {
		t.Errorf("prompt = %s", prompt)
	}
}
