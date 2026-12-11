package engine_test

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

// leadRole is a role that a Lead starts with the text of the Lead.
type leadRole struct {
	name string
	role string
	// connect starts a server with the Workstream #12 and a Lead that plays lead.
	connect func(t *testing.T, fake *testkit.FakeGitHub, lead string) (*testserver.Server, string)
	// start gives the script of a Lead that starts the role with text.
	start func(text string) string
}

var leadRoles = []leadRole{
	{
		name: "Researcher",
		role: engine.ResearcherRole,
		connect: func(t *testing.T, fake *testkit.FakeGitHub, lead string) (*testserver.Server, string) {
			return connectResearch(t, fake, lead)
		},
		start: func(text string) string {
			return fmt.Sprintf("[[prompts]]\nwhen = \"# Researcher message\"\nreply = [\"Seen\"]\n\n[[prompts]]\nwhen = \"Start the role now.\"\ncall = { tool = \"start_researcher\", arguments = { repository = \"owner/shop\", question = %q } }\n", text)
		},
	},
	{
		name: "Operator",
		role: engine.OperatorRole,
		connect: func(t *testing.T, fake *testkit.FakeGitHub, lead string) (*testserver.Server, string) {
			return connectOperator(t, fake, lead+operatorWork)
		},
		start: func(text string) string {
			return fmt.Sprintf("[[prompts]]\nwhen = \"# Operator message\"\nreply = [\"Seen\"]\n\n[[prompts]]\nwhen = \"Start the role now.\"\ncall = { tool = \"start_operator\", arguments = { text = %q } }\n", text)
		},
	},
}

// roleAnswer starts the role with the message of the Owner, and gives the first prompt of its session and the text
// that its agent replied.
func roleAnswer(t *testing.T, server *testserver.Server, role string) (string, string) {
	t.Helper()
	session := testkit.WaitForValue(t, func() (store.Session, bool) {
		sessions := roleSessions(t, server, role)
		if len(sessions) == 0 {
			return store.Session{}, false
		}
		return sessions[0], sessions[0].EndedAt.Valid
	})
	prompts := promptTexts(t, server, session.ID)
	if len(prompts) != 1 {
		t.Fatalf("prompts = %q", prompts)
	}
	return prompts[0], reply(t, server, session.ID)
}

// addKnownAsset puts the file of an attachment in the folder of the Workstream repository, as an earlier download did.
func addKnownAsset(t *testing.T, dataDir, name string, data []byte) string {
	t.Helper()
	path := assetFile(dataDir, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestTheResearcherAndTheOperatorGetTheImagesOfTheBriefAsBlocksAndMarks(t *testing.T) {
	t.Parallel()
	for _, role := range leadRoles {
		t.Run(role.name, func(t *testing.T) {
			t.Parallel()
			fake := testkit.NewFakeGitHub(t)
			mockup := pngData("mockup")
			fake.AddAsset(assetID(1), mockup)
			server, dataDir := role.connect(t, fake, role.start("Look it up."))
			brief := "Ship loyalty plans.\n\n![mockup](" + fake.AssetURL(assetID(1)) + ")"
			fake.SetBody(shop, 12, brief)
			testkit.WaitFor(t, func() bool { return briefOf(t, server, 12) == brief })

			sendChat(t, server, leadChat, "Start the role now.")

			prompt, answer := roleAnswer(t, server, role.role)
			if want := "[attachment 1: " + assetFile(dataDir, assetID(1)+".png") + "]"; !strings.Contains(prompt, want) {
				t.Errorf("the prompt has no %q: %s", want, prompt)
			}
			if strings.Contains(prompt, "/user-attachments/") {
				t.Errorf("the prompt has a link of an attachment: %s", prompt)
			}
			if blocks := strings.Count(answer, "image image/"); blocks != 1 || !strings.Contains(answer, imageBlock("image/png", mockup)) {
				t.Errorf("the agent got %d image blocks, want only the mockup: %s", blocks, answer)
			}
		})
	}
}

func TestATextOfTheLeadGivesABlockForALinkToAKnownAssetAndKeepsALinkToAnUnknownAsset(t *testing.T) {
	t.Parallel()
	for _, role := range leadRoles {
		t.Run(role.name, func(t *testing.T) {
			t.Parallel()
			fake := testkit.NewFakeGitHub(t)
			known, unknown := fake.AssetURL(assetID(2)), fake.AssetURL(assetID(3))
			server, dataDir := role.connect(t, fake, role.start("Compare ![known]("+known+") with ![unknown]("+unknown+")."))
			screen := pngData("screen")
			addKnownAsset(t, dataDir, assetID(2)+".png", screen)

			sendChat(t, server, leadChat, "Start the role now.")

			prompt, answer := roleAnswer(t, server, role.role)
			if want := "Compare ![known]([attachment 1: " + assetFile(dataDir, assetID(2)+".png") + "]) with ![unknown](" + unknown + ")."; !strings.Contains(prompt, want) {
				t.Errorf("the prompt has no %q: %s", want, prompt)
			}
			if strings.Contains(prompt, known) {
				t.Errorf("the prompt keeps the link of the known asset: %s", prompt)
			}
			if blocks := strings.Count(answer, "image image/"); blocks != 1 || !strings.Contains(answer, imageBlock("image/png", screen)) {
				t.Errorf("the agent got %d image blocks, want only the known asset: %s", blocks, answer)
			}
			if reads, downloads := fake.BodyHTMLReads(), fake.AssetReads(); reads != 0 || downloads != 0 {
				t.Errorf("Mobius read body_html %d times and downloaded %d files for a text of the Lead, want 0 and 0", reads, downloads)
			}
		})
	}
}

func TestTheImagesOfTheBriefAndOfTheTextOfTheLeadShareTheLimitOfTenBlocks(t *testing.T) {
	t.Parallel()
	for _, role := range leadRoles {
		t.Run(role.name, func(t *testing.T) {
			t.Parallel()
			fake := testkit.NewFakeGitHub(t)
			var brief, text strings.Builder
			brief.WriteString("Ship loyalty plans.\n")
			for i := 1; i <= 6; i++ {
				fake.AddAsset(assetID(i), pngData(fmt.Sprintf("brief %d", i)))
				fmt.Fprintf(&brief, "\n![brief](%s)", fake.AssetURL(assetID(i)))
			}
			for i := 7; i <= 12; i++ {
				fmt.Fprintf(&text, "![text](%s) ", fake.AssetURL(assetID(i)))
			}
			server, dataDir := role.connect(t, fake, role.start(text.String()))
			for i := 7; i <= 12; i++ {
				addKnownAsset(t, dataDir, assetID(i)+".png", pngData(fmt.Sprintf("text %d", i)))
			}
			fake.SetBody(shop, 12, brief.String())
			testkit.WaitFor(t, func() bool { return briefOf(t, server, 12) == brief.String() })

			sendChat(t, server, leadChat, "Start the role now.")

			prompt, answer := roleAnswer(t, server, role.role)
			if blocks := strings.Count(answer, "image image/"); blocks != 10 {
				t.Errorf("the agent got %d image blocks, want 10: %s", blocks, answer)
			}
			if marks := strings.Count(prompt, "[attachment "); marks != 12 {
				t.Errorf("the prompt has %d marks, want 12: %s", marks, prompt)
			}
		})
	}
}
