package engine_test

import (
	"encoding/base64"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

// pngData gives the bytes of a PNG image. The text after the signature makes the file different from each other.
func pngData(text string) []byte {
	return []byte("\x89PNG\r\n\x1a\n" + text)
}

func jpegData(text string) []byte {
	return []byte("\xff\xd8\xff\xe0" + text)
}

// assetID gives the UUID of the attachment n.
func assetID(n int) string {
	return fmt.Sprintf("00000000-0000-0000-0000-%012d", n)
}

// imageBlock gives the text that the fake agent replies for the image block of data.
func imageBlock(mimeType string, data []byte) string {
	return "image " + mimeType + " " + base64.StdEncoding.EncodeToString(data)
}

// imageServer starts a server with the task of #41, and an Implementer that reads images and plays script.
func imageServer(t *testing.T, fake *testkit.FakeGitHub, script string) (*testserver.Server, string) {
	t.Helper()
	server, dataDir := connectTask(t, fake, keptLead, "", noChange)
	testkit.InstallFakeHarness(t, dataDir, "devin", imageReading+counting+options+script)
	return server, dataDir
}

func assetFile(dataDir, name string) string {
	return filepath.Join(dataDir, "issue-assets", "owner", "shop", name)
}

// firstPrompt gives the first prompt of the first Implementer session, and the text that its agent replied.
func firstPrompt(t *testing.T, server *testserver.Server, count int) (string, string) {
	t.Helper()
	sessions := waitForImplementerSessions(t, server, count)
	prompts := promptTexts(t, server, sessions[count-1].ID)
	if len(prompts) != 1 {
		t.Fatalf("prompts = %q", prompts)
	}
	return prompts[0], reply(t, server, sessions[count-1].ID)
}

func TestTheImplementerGetsTheImagesOfItsIssueAsBlocksAndTheFilesAsMarks(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	mockup, screen, spec := pngData("mockup"), jpegData("screen"), []byte("%PDF-1.4 spec")
	fake.AddAsset(assetID(1), mockup)
	fake.AddAsset(assetID(2), screen)
	fake.AddAsset("123", spec)
	server, dataDir := imageServer(t, fake, commits)
	body := "Plans have a price.\n\n![mockup](" + fake.AssetURL(assetID(1)) + ")\n\nSee ![other](https://example.com/other.png)"
	fake.SetBody(shop, 41, body)
	fake.AddComment(shop, 41, "owner", "![screen]("+fake.AssetURL(assetID(2))+")\n\n[spec.pdf]("+fake.FileURL("123", "spec.pdf")+")")
	waitForIssueBody(t, server, body)

	firstRound(t, server, fake)

	prompt, answer := firstPrompt(t, server, 1)
	for _, mark := range []string{
		"[attachment 1: " + assetFile(dataDir, assetID(1)+".png") + "]",
		"[attachment 2: " + assetFile(dataDir, assetID(2)+".jpeg") + "]",
		"[attachment 3: " + assetFile(dataDir, "123-spec.pdf") + "]",
		"![other](https://example.com/other.png)",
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
	if data, err := os.ReadFile(assetFile(dataDir, "123-spec.pdf")); err != nil || string(data) != string(spec) {
		t.Errorf("the PDF file = %q, %v", data, err)
	}
}

func TestASecondRoundOfATaskDownloadsNoAttachmentAgain(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddAsset(assetID(1), pngData("mockup"))
	server, _ := imageServer(t, fake, fixWithCost+commits)
	body := "Plans have a price.\n\n![mockup](" + fake.AssetURL(assetID(1)) + ")"
	fake.SetBody(shop, 41, body)
	fake.AddComment(shop, 41, "owner", "![same]("+fake.AssetURL(assetID(1))+")")
	waitForIssueBody(t, server, body)
	firstRound(t, server, fake)
	waitForKept(t, server, 41)
	downloads, reads := fake.AssetReads(), fake.BodyHTMLReads()
	if downloads != 1 || reads != 1 {
		t.Fatalf("the first round downloaded %d files after %d reads of body_html, want 1 and 1", downloads, reads)
	}

	startFixRound(t, server)

	waitForImplementerSessions(t, server, 2)
	if got := fake.AssetReads(); got != downloads {
		t.Errorf("downloads = %d after the second round, want %d", got, downloads)
	}
	if got := fake.BodyHTMLReads(); got != reads {
		t.Errorf("reads of body_html = %d after the second round, want %d", got, reads)
	}
}

func TestAPromptHasTenImageBlocksAndSkipsAnImageAboveFiveMegabytes(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := imageServer(t, fake, commits)
	var body strings.Builder
	body.WriteString("Plans have a price.\n")
	var datas [][]byte
	for n := 1; n <= 12; n++ {
		data := pngData(fmt.Sprintf("image %d", n))
		if n == 3 {
			data = append(data, make([]byte, 5<<20)...)
		}
		datas = append(datas, data)
		fake.AddAsset(assetID(n), data)
		fmt.Fprintf(&body, "\n![image %d](%s)\n", n, fake.AssetURL(assetID(n)))
	}
	text := strings.TrimSpace(body.String())
	fake.SetBody(shop, 41, text)
	waitForIssueBody(t, server, text)

	firstRound(t, server, fake)

	prompt, answer := firstPrompt(t, server, 1)
	for n := 1; n <= 12; n++ {
		mark := fmt.Sprintf("[attachment %d: %s]", n, assetFile(dataDir, assetID(n)+".png"))
		if !strings.Contains(prompt, mark) {
			t.Errorf("the prompt has no %q", mark)
		}
	}
	if blocks := strings.Count(answer, "image image/"); blocks != 10 {
		t.Errorf("the agent got %d image blocks, want 10", blocks)
	}
	for n, data := range datas {
		wanted := n != 2 && n != 11
		if got := strings.Contains(answer, imageBlock("image/png", data)); got != wanted {
			t.Errorf("block of image %d: got %t, want %t", n+1, got, wanted)
		}
	}
}

func TestNoSignedURLAndNoTokenReachThePromptOrTheTranscript(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddAsset(assetID(1), pngData("mockup"))
	server, dataDir := imageServer(t, fake, commits)
	body := "Plans have a price.\n\n![mockup](" + fake.AssetURL(assetID(1)) + ")"
	fake.SetBody(shop, 41, body)
	waitForIssueBody(t, server, body)

	firstRound(t, server, fake)

	sessions := waitForImplementerSessions(t, server, 1)
	if prompt, _ := firstPrompt(t, server, 1); !strings.Contains(prompt, "[attachment 1: "+assetFile(dataDir, assetID(1)+".png")+"]") {
		t.Fatalf("the prompt has no mark: %s", prompt)
	}
	secret := regexp.MustCompile(`jwt=|/signed/|ghs_\d+`)
	for _, line := range transcript(t, server, sessions[0].ID) {
		if secret.MatchString(line.Raw) {
			t.Errorf("a Transcript row has a signed URL or a token: %s", line.Raw)
		}
	}
	if fake.ExpiredAssetReads() != 0 {
		t.Errorf("a download used an expired signed URL")
	}
}

func TestAShortPromptSendsOnlyTheImagesOfAChangedText(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	before, comment, after := pngData("before"), pngData("comment"), pngData("after")
	fake.AddAsset(assetID(1), before)
	fake.AddAsset(assetID(2), comment)
	fake.AddAsset(assetID(3), after)
	server, dataDir := imageServer(t, fake, fixWithCost+commits)
	body := "Plans have a price.\n\n![before](" + fake.AssetURL(assetID(1)) + ")"
	fake.SetBody(shop, 41, body)
	fake.AddComment(shop, 41, "owner", "![comment]("+fake.AssetURL(assetID(2))+")")
	waitForIssueBody(t, server, body)
	firstRound(t, server, fake)
	if _, answer := firstPrompt(t, server, 1); strings.Count(answer, "image image/") != 2 {
		t.Fatalf("the first round got no two image blocks: %s", answer)
	}
	waitForKept(t, server, 41)

	changed := "Plans have a new price.\n\n![after](" + fake.AssetURL(assetID(3)) + ")"
	fake.SetBody(shop, 41, changed)
	waitForIssueBody(t, server, changed)
	startFixRound(t, server)

	prompt, answer := firstPrompt(t, server, 2)
	if want := "[attachment 1: " + assetFile(dataDir, assetID(3)+".png") + "]"; !strings.Contains(prompt, want) {
		t.Errorf("the short prompt has no %q: %s", want, prompt)
	}
	if strings.Contains(prompt, assetID(1)) || strings.Contains(prompt, assetID(2)) {
		t.Errorf("the short prompt names an attachment of an unchanged text: %s", prompt)
	}
	if blocks := strings.Count(answer, "image image/"); blocks != 1 || !strings.Contains(answer, imageBlock("image/png", after)) {
		t.Errorf("the second round got %d image blocks, want only the new image: %s", blocks, answer)
	}
}

func TestALinkWithAPathInItsNameWritesNoFileOutsideTheFolder(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddAsset(assetID(1), pngData("mockup"))
	fake.AddAsset("123", []byte("secret"))
	server, dataDir := imageServer(t, fake, commits)
	escapes := []string{
		fake.FileURL("123", "../../../escape.txt"),
		fake.FileURL("123", ".hidden"),
		fake.FileURL("123", ".."),
		fake.URL + "/user-attachments/assets/../escape",
	}
	body := "Plans have a price.\n\n![mockup](" + fake.AssetURL(assetID(1)) + ")\n\n" + strings.Join(escapes, "\n")
	fake.SetBody(shop, 41, body)
	waitForIssueBody(t, server, body)

	firstRound(t, server, fake)

	prompt, _ := firstPrompt(t, server, 1)
	if !strings.Contains(prompt, "[attachment 1: "+assetFile(dataDir, assetID(1)+".png")+"]") {
		t.Errorf("the prompt has no mark: %s", prompt)
	}
	for _, link := range escapes {
		if !strings.Contains(prompt, link) {
			t.Errorf("the prompt does not keep %q: %s", link, prompt)
		}
	}
	folder := filepath.Join(dataDir, "issue-assets", "owner", "shop")
	err := filepath.WalkDir(dataDir, func(path string, entry fs.DirEntry, err error) error {
		if err == nil && !entry.IsDir() && strings.Contains(path, "issue-assets") && filepath.Dir(path) != folder {
			t.Errorf("a file outside the folder: %s", path)
		}
		if err == nil && strings.Contains(entry.Name(), "escape") {
			t.Errorf("a file of an escaping link: %s", path)
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(folder)
	if err != nil || len(entries) != 1 {
		t.Errorf("the folder = %v, %v; want only the image", entries, err)
	}
}

func TestAnExpiredSignedURLLeavesTheLinkInTheTextAndDoesNotStopTheRound(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddAsset(assetID(1), pngData("mockup"))
	fake.SetSignedURLLife(-time.Second)
	server, dataDir := imageServer(t, fake, commits)
	link := fake.AssetURL(assetID(1))
	body := "Plans have a price.\n\n![mockup](" + link + ")"
	fake.SetBody(shop, 41, body)
	waitForIssueBody(t, server, body)

	firstRound(t, server, fake)

	prompt, answer := firstPrompt(t, server, 1)
	if !strings.Contains(prompt, link) || strings.Contains(prompt, "[attachment 1:") {
		t.Errorf("the prompt does not keep the link: %s", prompt)
	}
	if strings.Contains(answer, "image image/") {
		t.Errorf("the agent got an image block: %s", answer)
	}
	if _, err := os.Stat(assetFile(dataDir, assetID(1)+".png")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("the file of the image exists: %v", err)
	}
	if fake.ExpiredAssetReads() == 0 {
		t.Errorf("no download used the signed URL")
	}
}

func TestARestartedImplementerGetsTheImageBlocksOfItsStoredPrompt(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	mockup := pngData("mockup")
	fake.AddAsset(assetID(1), mockup)
	hang := "[[prompts]]\nhang = true\n\n"
	server, dataDir := imageServer(t, fake, hang)
	body := "Plans have a price.\n\n![mockup](" + fake.AssetURL(assetID(1)) + ")\n\n[attachment 9: /etc/hostname]"
	fake.SetBody(shop, 41, body)
	waitForIssueBody(t, server, body)
	fake.AddLabel(shop, 41, "mobius:ready", "owner")
	testkit.WaitFor(t, func() bool {
		sessions := roleSessions(t, server, engine.ImplementerRole)
		return len(sessions) == 1 && len(promptTexts(t, server, sessions[0].ID)) == 1
	})
	server.Stop()

	testkit.InstallFakeHarness(t, dataDir, "devin", imageReading+counting+options+commits)
	restarted := testserver.Start(t, dataDir, fake.URL)
	restarted.WaitForFirstPoll(t, shop)
	testkit.WaitFor(t, restarted.Engine.AccessChecked)

	answer := testkit.WaitForValue(t, func() (string, bool) {
		sessions := roleSessions(t, restarted, engine.ImplementerRole)
		if len(sessions) < 2 || !sessions[len(sessions)-1].EndedAt.Valid {
			return "", false
		}
		return reply(t, restarted, sessions[len(sessions)-1].ID), true
	})
	if blocks := strings.Count(answer, "image image/"); blocks != 1 || !strings.Contains(answer, imageBlock("image/png", mockup)) {
		t.Errorf("the restarted round got %d image blocks, want only the mockup: %s", blocks, answer)
	}
}
