package engine_test

import (
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
)

// workstreamIssue adds the Workstream issue #12 with body before the server starts.
func workstreamIssue(fake *testkit.FakeGitHub, body string) {
	fake.AddIssue(shop, 12, "Integrate loyalty plans")
	fake.AddLabel(shop, 12, "mobius:workstream", "owner")
	fake.SetBody(shop, 12, body)
}

func TestTheLeadGetsTheImageOfACommentEventAsABlockAndTheFileAsAMark(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	first, second := pngData("first"), jpegData("second")
	fake.AddAsset(assetID(1), first)
	fake.AddAsset(assetID(2), second)
	server, dataDir := connectScript(t, fake, imageReading+options+"[[prompts]]\nreply = [\"Seen\"]\n\n[[prompts]]\nreply = [\"Seen again\"]\n", keepSessionOpen)

	firstLink := fake.AssetURL(assetID(1))
	fake.AddComment(shop, 12, "owner", "Use this layout: ![mockup]("+firstLink+")")
	testkit.WaitFor(t, func() bool { return eventDelivered(t, server) })
	secondLink := fake.AssetURL(assetID(2))
	fake.AddComment(shop, 12, "owner", "Now this one: ![screen]("+secondLink+")")

	testkit.WaitFor(t, func() bool { return len(leadPrompts(t, server)) == 2 })
	prompts := leadPrompts(t, server)
	for i, mark := range []string{
		"> Use this layout: ![mockup]([attachment 1: " + assetFile(dataDir, assetID(1)+".png") + "])",
		"> Now this one: ![screen]([attachment 1: " + assetFile(dataDir, assetID(2)+".jpeg") + "])",
	} {
		if !strings.Contains(prompts[i], mark) {
			t.Errorf("prompt %d has no %q: %s", i, mark, prompts[i])
		}
		if strings.Contains(prompts[i], "/user-attachments/") {
			t.Errorf("prompt %d has a link of an attachment: %s", i, prompts[i])
		}
	}
	session := chatSessions(t, server, leadChat, engine.LeadRole)[0]
	testkit.WaitFor(t, func() bool {
		return strings.Contains(reply(t, server, session.ID), "Seen again"+imageBlock("image/jpeg", second))
	})
	if got, want := reply(t, server, session.ID), "Seen"+imageBlock("image/png", first)+"Seen again"+imageBlock("image/jpeg", second); got != want {
		t.Errorf("reply = %q, want %q", got, want)
	}
	if data, err := os.ReadFile(assetFile(dataDir, assetID(1)+".png")); err != nil || string(data) != string(first) {
		t.Errorf("the file of the first image = %q, %v", data, err)
	}
	for _, line := range chatLines(t, server, leadChat) {
		if line.Author == "Event" && !strings.Contains(line.Text, firstLink) && !strings.Contains(line.Text, secondLink) {
			t.Errorf("an event message has no link of its attachment: %s", line.Text)
		}
		if strings.Contains(line.Text, "[attachment ") {
			t.Errorf("a chat message has a mark: %s", line.Text)
		}
	}
}

func TestTheFirstPromptOfTheLeadHasTheImageOfTheBriefAfterTheImagesOfTheOwnerMessage(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	mockup := pngData("mockup")
	fake.AddAsset(assetID(1), mockup)
	workstreamIssue(fake, "Ship loyalty plans.\n\n![mockup]("+fake.AssetURL(assetID(1))+")")
	server, dataDir := connectScript(t, fake, imageReading+options+"[[prompts]]\nreply = [\"Seen\"]\n", func(*config.Config) {})

	sendChatImages(t, server, leadChat, "Fix this screen", []engine.Image{jpegImage})

	session := endedChatSession(t, server, 0)
	if got, want := reply(t, server, session.ID), "Seen"+imageReply(jpegImage)+imageBlock("image/png", mockup); got != want {
		t.Errorf("reply = %q, want %q", got, want)
	}
	want := "# Brief\n\nShip loyalty plans.\n\n![mockup]([attachment 1: " + assetFile(dataDir, assetID(1)+".png") + "])"
	if prompt := promptTexts(t, server, session.ID)[0]; !strings.Contains(prompt, want) {
		t.Errorf("the prompt has no %q: %s", want, prompt)
	}
}

func TestReadIssueGivesTheMarkOfAnAttachmentOfACommentAndNoImageBlock(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	mockup := pngData("mockup")
	fake.AddAsset(assetID(1), mockup)
	workstreamIssue(fake, "Ship loyalty plans.")
	fake.AddIssue(shop, 41, "Plan API")
	fake.AddSubIssue(shop, 12, 41)
	fake.AddComment(shop, 41, "owner", "![mockup]("+fake.AssetURL(assetID(1))+")")
	server, dataDir := connectWith(t, fake, call("read_issue", `{ repository = "owner/shop", n = 41 }`), noChange)

	session := run(t, server, leadSpec(t), "Read #41.")

	got := reply(t, server, session)
	path := assetFile(dataDir, assetID(1)+".png")
	if want := "![mockup]([attachment 1: " + path + "])"; !strings.Contains(got, want) {
		t.Errorf("the tool result has no %q: %s", want, got)
	}
	if strings.Contains(got, "image image/") {
		t.Errorf("the tool result has an image block: %s", got)
	}
	if data, err := os.ReadFile(assetFile(dataDir, assetID(1)+".png")); err != nil || string(data) != string(mockup) {
		t.Errorf("the file = %q, %v", data, err)
	}
}

func TestNoSignedURLAndNoTokenReachTheLeadPromptTheToolResultOrTheChatMessage(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddAsset(assetID(1), pngData("event"))
	fake.AddAsset(assetID(2), pngData("comment"))
	workstreamIssue(fake, "Ship loyalty plans.")
	fake.AddIssue(shop, 41, "Plan API")
	fake.AddSubIssue(shop, 12, 41)
	fake.AddComment(shop, 41, "owner", "![comment]("+fake.AssetURL(assetID(2))+")")
	server, _ := connectScript(t, fake, imageReading+options+call("read_issue", `{ repository = "owner/shop", n = 41 }`), keepSessionOpen)

	fake.AddComment(shop, 12, "owner", "![event]("+fake.AssetURL(assetID(1))+")")

	testkit.WaitFor(t, func() bool { return eventDelivered(t, server) })
	session := chatSessions(t, server, leadChat, engine.LeadRole)[0]
	if got := reply(t, server, session.ID); !strings.Contains(got, "[attachment 1: ") {
		t.Fatalf("the tool result has no mark: %s", got)
	}
	secret := regexp.MustCompile(`jwt=|/signed/|ghs_\d+`)
	for _, line := range transcript(t, server, session.ID) {
		if secret.MatchString(line.Raw) {
			t.Errorf("a Transcript row has a signed URL or a token: %s", line.Raw)
		}
	}
	for _, line := range chatLines(t, server, leadChat) {
		if secret.MatchString(line.Text) {
			t.Errorf("a chat message has a signed URL or a token: %s", line.Text)
		}
	}
	if fake.ExpiredAssetReads() != 0 {
		t.Errorf("a download used an expired signed URL")
	}
}

func TestAFailedDownloadKeepsTheLinksAndTheLeadStillGetsTheEventTurnAndReadIssue(t *testing.T) {
	t.Parallel()
	for name, fail := range map[string]func(*testkit.FakeGitHub){
		"the HTML of the item": func(fake *testkit.FakeGitHub) { fake.FailBodyHTML(500) },
		"the signed URL":       func(fake *testkit.FakeGitHub) { fake.FailAssetReads(500) },
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			fake := testkit.NewFakeGitHub(t)
			fake.AddAsset(assetID(1), pngData("brief"))
			fake.AddAsset(assetID(2), pngData("event"))
			fake.AddAsset(assetID(3), pngData("comment"))
			briefLink, eventLink, commentLink := fake.AssetURL(assetID(1)), fake.AssetURL(assetID(2)), fake.AssetURL(assetID(3))
			workstreamIssue(fake, "Ship loyalty plans.\n\n![brief]("+briefLink+")")
			fake.AddIssue(shop, 41, "Plan API")
			fake.AddSubIssue(shop, 12, 41)
			fake.AddComment(shop, 41, "owner", "![comment]("+commentLink+")")
			fail(fake)
			server, _ := connectScript(t, fake, imageReading+options+call("read_issue", `{ repository = "owner/shop", n = 41 }`), keepSessionOpen)

			fake.AddComment(shop, 12, "owner", "![event]("+eventLink+")")

			testkit.WaitFor(t, func() bool { return eventDelivered(t, server) })
			session := chatSessions(t, server, leadChat, engine.LeadRole)[0]
			prompt := leadPrompts(t, server)[0]
			got := reply(t, server, session.ID)
			marked := regexp.MustCompile(`\[attachment [0-9]+: /`)
			if marked.MatchString(prompt) || marked.MatchString(got) {
				t.Errorf("a failed download gave a mark: %s\n%s", prompt, got)
			}
			for _, want := range []string{briefLink, eventLink} {
				if !strings.Contains(prompt, want) {
					t.Errorf("the prompt has no link %q: %s", want, prompt)
				}
			}
			for _, want := range []string{"owner/shop#41 Plan API (issue, open)", commentLink} {
				if !strings.Contains(got, want) {
					t.Errorf("the tool result has no %q: %s", want, got)
				}
			}
		})
	}
}
