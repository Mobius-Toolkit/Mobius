package engine_test

import (
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

// reviewerImageServer starts a server with the task of #41. Its Lead and Reviewer read images and play lead, and its
// Implementer commits a change in each round.
func reviewerImageServer(t *testing.T, fake *testkit.FakeGitHub, lead string) (*testserver.Server, string) {
	t.Helper()
	server, dataDir := connectTask(t, fake, lead, "", noChange)
	testkit.InstallFakeHarness(t, dataDir, "claude-agent-acp", imageReading+options+lead)
	testkit.InstallFakeHarness(t, dataDir, "devin", imageReading+counting+options+fixReplies+commits)
	return server, dataDir
}

// reviewerPromptAndReply gives the first prompt of the Reviewer session number, and the text that its agent replied.
func reviewerPromptAndReply(t *testing.T, server *testserver.Server, number int) (string, string) {
	t.Helper()
	session := endedReviewers(t, server, number)[number-1]
	prompts := promptTexts(t, server, session.ID)
	if len(prompts) == 0 {
		t.Fatalf("the Reviewer session %d has no prompt", session.ID)
	}
	return prompts[0], reply(t, server, session.ID)
}

func TestTheReviewerGetsTheImagesOfItsIssueAndOfAReviewThreadAsBlocksAndTheFilesAsMarks(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	mockup, screen := pngData("mockup"), jpegData("screen")
	fake.AddAsset(assetID(1), mockup)
	fake.AddAsset(assetID(2), screen)
	secondReview := "[[prompts]]\nwhen = \"[attachment 2:\"\nshell = \"true\"\n\n"
	firstReview := "[[prompts]]\nwhen = \"You are the Reviewer\"\ncall = { tool = \"submit_review\", arguments = { body = \"One finding.\", comments = [{ path = \"plan.txt\", line = 1, body = \"Compare with ![screen](" + fake.AssetURL(assetID(2)) + ")\" }] } }\n\n"
	server, dataDir := reviewerImageServer(t, fake, secondReview+firstReview+leadStarts)
	body := "Plans have a price.\n\n![mockup](" + fake.AssetURL(assetID(1)) + ")"
	fake.SetBody(shop, 41, body)
	waitForIssueBody(t, server, body)

	fake.AddLabel(shop, 41, "mobius:ready", "owner")

	prompt, answer := reviewerPromptAndReply(t, server, 2)
	for _, mark := range []string{
		"[attachment 1: " + assetFile(dataDir, assetID(1)+".png") + "]",
		"[attachment 2: " + assetFile(dataDir, assetID(2)+".jpeg") + "]",
	} {
		if !strings.Contains(prompt, mark) {
			t.Errorf("the prompt has no %q: %s", mark, prompt)
		}
	}
	if strings.Contains(prompt, "/user-attachments/") {
		t.Errorf("the prompt has a link of an attachment: %s", prompt)
	}
	for _, want := range []string{imageBlock("image/png", mockup), imageBlock("image/jpeg", screen)} {
		if !strings.Contains(answer, want) {
			t.Errorf("the agent got no block %q: %s", want, answer)
		}
	}
	if blocks := strings.Count(answer, "image image/"); blocks != 2 {
		t.Errorf("the agent got %d image blocks, want 2", blocks)
	}
}

func TestTheReviewerDownloadsNoAttachmentThatTheImplementerOfTheTaskDownloaded(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	mockup := pngData("mockup")
	fake.AddAsset(assetID(1), mockup)
	server, dataDir := reviewerImageServer(t, fake, noFinding+leadStarts)
	body := "Plans have a price.\n\n![mockup](" + fake.AssetURL(assetID(1)) + ")"
	fake.SetBody(shop, 41, body)
	waitForIssueBody(t, server, body)

	firstRound(t, server, fake)

	prompt, answer := reviewerPromptAndReply(t, server, 1)
	if want := "[attachment 1: " + assetFile(dataDir, assetID(1)+".png") + "]"; !strings.Contains(prompt, want) {
		t.Errorf("the prompt has no %q: %s", want, prompt)
	}
	if blocks := strings.Count(answer, "image image/"); blocks != 1 || !strings.Contains(answer, imageBlock("image/png", mockup)) {
		t.Errorf("the agent got %d image blocks, want only the mockup: %s", blocks, answer)
	}
	if downloads, reads := fake.AssetReads(), fake.BodyHTMLReads(); downloads != 1 || reads != 1 {
		t.Errorf("the Implementer and the Reviewer made %d downloads after %d reads of body_html, want 1 and 1", downloads, reads)
	}
	if sessions := roleSessions(t, server, engine.ReviewerRole); len(sessions) != 1 {
		t.Errorf("Reviewer sessions = %d, want 1", len(sessions))
	}
}
