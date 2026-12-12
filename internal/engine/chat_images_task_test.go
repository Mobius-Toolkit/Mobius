package engine_test

import (
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

const uiURL = "https://mobius.example.com"

// sendMockups sends a message of the Owner with two images to the Lead chat, and gives the id of the message.
func sendMockups(t *testing.T, server *testserver.Server) (int64, []engine.Image) {
	t.Helper()
	images := []engine.Image{{MIMEType: "image/png", Data: pngData("mockup")}, {MIMEType: "image/jpeg", Data: jpegData("screen")}}
	sendChatImages(t, server, leadChat, "Mockups.", images)
	for _, message := range chatView(t, server, leadChat).Messages {
		if message.Author == "Owner" {
			return message.ID, images
		}
	}
	t.Fatal("the chat has no message of the Owner")
	return 0, nil
}

func imageNames(message int64) []string {
	return []string{fmt.Sprintf("chat-image %d/0", message), fmt.Sprintf("chat-image %d/1", message)}
}

func imageLines(message int64, link bool) string {
	var lines []string
	for position, name := range imageNames(message) {
		line := "- " + name
		if link {
			line += fmt.Sprintf(": %s/api/chat/messages/%d/images/%d", uiURL, message, position)
		}
		lines = append(lines, line)
	}
	return strings.Join(lines, "\n")
}

func TestTheLeadGetsTheNamesOfTheImagesOfAnOwnerMessageInItsPromptAndItsHistory(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectScript(t, fake, imageReading+options+"[[prompts]]\nreply = [\"Seen\"]\n", func(*config.Config) {})

	message, _ := sendMockups(t, server)

	first := endedChatSession(t, server, 0)
	names := "[2 images: " + strings.Join(imageNames(message), ", ") + "]"
	if prompt := promptTexts(t, server, first.ID)[0]; !strings.Contains(prompt, "# Owner message\n\nMockups.\n"+names) {
		t.Errorf("the first prompt has no %q: %s", names, prompt)
	}

	sendChat(t, server, leadChat, "Now plan it.")

	second := endedChatSession(t, server, 1)
	if prompt := promptTexts(t, server, second.ID)[0]; !strings.Contains(prompt, "):\nMockups.\n"+names+"\n\n") {
		t.Errorf("the chat history has no %q: %s", names, prompt)
	}
}

func TestCreateIssueWithImagesCopiesThemAndAddsTheImagesSection(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		name   string
		adjust func(*config.Config)
		link   bool
	}{
		{"with ui_url", withUIURL, true},
		{"with no ui_url", noChange, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			fake := testkit.NewFakeGitHub(t)
			server, dataDir := connectWith(t, fake, "[[prompts]]\nreply = [\"Seen\"]\n", c.adjust)
			message, images := sendMockups(t, server)
			start(t, server, leadSpec(t))
			callTool := mcpCaller(t, dataDir)

			got := callTool("create_issue", map[string]any{"repository": "owner/shop", "title": "Add plan model", "body": "Use the mockups.", "parent": "owner/shop#12", "blocked_by": []string{}, "images": imageNames(message)})

			if got != "Created owner/shop#13." {
				t.Fatalf("create_issue = %q", got)
			}
			for position, name := range []string{fmt.Sprintf("chat-%d-0.png", message), fmt.Sprintf("chat-%d-1.jpeg", message)} {
				if data, err := os.ReadFile(assetFile(dataDir, name)); err != nil || string(data) != string(images[position].Data) {
					t.Errorf("the copy %s = %q, %v", name, data, err)
				}
			}
			want := "Use the mockups.\n\n## Images\n\n" + imageLines(message, c.link)
			if body := storedBody(t, server, 13); body != want {
				t.Errorf("issues.body = %q, want %q", body, want)
			}
			if _, body := fake.Issue(shop, 13); !strings.HasPrefix(body, want) {
				t.Errorf("github body = %q, want the start %q", body, want)
			}
		})
	}
}

func TestEditIssueBodyWithImagesKeepsTheReplacementsAndAddsTheLinesOneTime(t *testing.T) {
	t.Parallel()
	server, fake, callTool := editBodyServer(t, "Goal\nPrice: 5")
	message, _ := sendMockups(t, server)
	arguments := map[string]any{"repository": "owner/shop", "n": 41, "images": imageNames(message)[:1]}

	arguments["replacements"] = []map[string]string{{"old": "Price: 5", "new": "Price: 7"}}
	got := callTool("edit_issue_body", arguments)

	if got != "Changed the body of owner/shop#41." {
		t.Errorf("edit_issue_body = %q", got)
	}
	want := "Goal\nPrice: 7\n\n## Images\n\n" + strings.SplitN(imageLines(message, true), "\n", 2)[0]
	if body := storedBody(t, server, 41); body != want {
		t.Errorf("issues.body = %q, want %q", body, want)
	}

	delete(arguments, "replacements")
	got = callTool("edit_issue_body", arguments)

	if got != "Changed the body of owner/shop#41." {
		t.Errorf("the second edit_issue_body = %q", got)
	}
	if body := storedBody(t, server, 41); body != want {
		t.Errorf("issues.body after the second call = %q, want %q", body, want)
	}
	if _, body := fake.Issue(shop, 41); body != want+"\n\n"+chatLink {
		t.Errorf("github body = %q", body)
	}

	arguments["images"] = imageNames(message)
	callTool("edit_issue_body", arguments)

	want = "Goal\nPrice: 7\n\n## Images\n\n" + imageLines(message, true)
	if body := storedBody(t, server, 41); body != want {
		t.Errorf("issues.body after the third call = %q, want %q", body, want)
	}
}

func TestAToolRefusesAnImageNameWithTheWrongFormOrWithNoChatImageAndChangesNothing(t *testing.T) {
	t.Parallel()
	const original = "Goal\nPrice: 5"
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := connectWith(t, fake, "[[prompts]]\nreply = [\"Seen\"]\n", withUIURL)
	fake.AddIssue(shop, 41, "Plan table")
	fake.SetBody(shop, 41, original)
	fake.AddSubIssue(shop, 12, 41)
	start(t, server, leadSpec(t))
	testkit.WaitFor(t, func() bool { return storedBody(t, server, 41) == original })
	callTool := mcpCaller(t, dataDir)
	message, _ := sendMockups(t, server)
	changes := bodyChanges(t, server)

	for _, c := range []struct{ name, image, want string }{
		{"wrong form", "mockup.png", `"mockup.png" is not a chat image name. A name has the form chat-image <message id>/<position>.`},
		{"no position", fmt.Sprintf("chat-image %d", message), fmt.Sprintf(`"chat-image %d" is not a chat image name. A name has the form chat-image <message id>/<position>.`, message)},
		{"leading zero in the position", fmt.Sprintf("chat-image %d/01", message), fmt.Sprintf(`"chat-image %d/01" is not a chat image name. A name has the form chat-image <message id>/<position>.`, message)},
		{"leading zero in the message id", fmt.Sprintf("chat-image 0%d/0", message), fmt.Sprintf(`"chat-image 0%d/0" is not a chat image name. A name has the form chat-image <message id>/<position>.`, message)},
		{"no message", "chat-image 999/0", `"chat-image 999/0" names no chat image.`},
		{"no position in the message", fmt.Sprintf("chat-image %d/2", message), fmt.Sprintf(`"chat-image %d/2" names no chat image.`, message)},
	} {
		images := []string{imageNames(message)[0], c.image}
		got := callTool("edit_issue_body", map[string]any{"repository": "owner/shop", "n": 41, "images": images})
		if got != c.want {
			t.Errorf("%s: edit_issue_body = %q, want %q", c.name, got, c.want)
		}
		got = callTool("create_issue", map[string]any{"repository": "owner/shop", "title": "Add plan model", "body": "Use it.", "parent": "owner/shop#12", "blocked_by": []string{}, "images": images})
		if got != c.want {
			t.Errorf("%s: create_issue = %q, want %q", c.name, got, c.want)
		}
		if body := storedBody(t, server, 41); body != original {
			t.Errorf("%s: issues.body = %q", c.name, body)
		}
		if _, body := fake.Issue(shop, 41); body != original {
			t.Errorf("%s: github body = %q", c.name, body)
		}
		if got := bodyChanges(t, server); got != changes {
			t.Errorf("%s: outgoing body changes = %d, want %d", c.name, got, changes)
		}
		if fake.HasIssue(shop, 42) {
			t.Errorf("%s: create_issue created an issue", c.name)
		}
		if _, err := os.Stat(assetFile(dataDir, fmt.Sprintf("chat-%d-0.png", message))); err == nil {
			t.Errorf("%s: Mobius copied the valid image of the refused call", c.name)
		}
	}
}

func TestTheImplementerAndTheReviewerGetTheChatImageOfTheirIssueAsABlockAndAMark(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := reviewerImageServer(t, fake, noFinding+leadStarts)
	message, images := sendMockups(t, server)
	start(t, server, leadSpec(t))
	name := imageNames(message)[0]

	got := mcpCaller(t, dataDir)("edit_issue_body", map[string]any{"repository": "owner/shop", "n": 41, "images": []string{name}})

	if got != "Changed the body of owner/shop#41." {
		t.Fatalf("edit_issue_body = %q", got)
	}
	waitForIssueBody(t, server, "Plans have a price.\n\n## Images\n\n- "+name)

	firstRound(t, server, fake)

	mark := name + " [attachment 1: " + assetFile(dataDir, fmt.Sprintf("chat-%d-0.png", message)) + "]"
	block := imageBlock("image/png", images[0].Data)
	prompt, answer := firstPrompt(t, server, 1)
	if want := "- " + mark; !strings.Contains(prompt, want) {
		t.Errorf("the prompt of the Implementer has no %q: %s", want, prompt)
	}
	if blocks := strings.Count(answer, "image image/"); blocks != 1 || !strings.Contains(answer, block) {
		t.Errorf("the Implementer got %d image blocks, want only the chat image: %s", blocks, answer)
	}
	prompt, answer = reviewerPromptAndReply(t, server, 1)
	if want := "- " + mark; !strings.Contains(prompt, want) {
		t.Errorf("the prompt of the Reviewer has no %q: %s", want, prompt)
	}
	if blocks := strings.Count(answer, "image image/"); blocks != 1 || !strings.Contains(answer, block) {
		t.Errorf("the Reviewer got %d image blocks, want only the chat image: %s", blocks, answer)
	}
}

func TestAFullBodyFromReadIssueKeepsTheChatImageForTheImplementer(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := reviewerImageServer(t, fake, noFinding+leadStarts)
	message, images := sendMockups(t, server)
	start(t, server, leadSpec(t))
	callTool := mcpCaller(t, dataDir)
	name := imageNames(message)[0]
	callTool("edit_issue_body", map[string]any{"repository": "owner/shop", "n": 41, "images": []string{name}})
	section := "## Images\n\n- " + name
	body := "Plans have a price.\n\n" + section
	waitForIssueBody(t, server, body)

	read := callTool("read_issue", map[string]any{"repository": "owner/shop", "n": 41})

	if !strings.Contains(read, section) || strings.Contains(read, "[attachment") {
		t.Fatalf("read_issue = %q, want the section %q and no mark", read, section)
	}
	_, fromSection, _ := strings.Cut(read, section)
	copied := section + strings.SplitN(fromSection, "\n", 2)[0]
	callTool("edit_issue_body", map[string]any{"repository": "owner/shop", "n": 41, "body": "Plans have a price in cents.\n\n" + copied})
	waitForIssueBody(t, server, "Plans have a price in cents.\n\n"+section)
	callTool("edit_issue_body", map[string]any{"repository": "owner/shop", "n": 41, "images": []string{name}})
	if got := storedBody(t, server, 41); got != "Plans have a price in cents.\n\n"+section {
		t.Errorf("issues.body = %q", got)
	}

	firstRound(t, server, fake)

	_, answer := firstPrompt(t, server, 1)
	if blocks := strings.Count(answer, "image image/"); blocks != 1 || !strings.Contains(answer, imageBlock("image/png", images[0].Data)) {
		t.Errorf("the Implementer got %d image blocks, want only the chat image: %s", blocks, answer)
	}
}

func TestThePromptOfALeadSessionKeepsTheNameOfAChatImageThatTheBriefHas(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := connectWith(t, fake, "[[prompts]]\nreply = [\"Seen\"]\n", withUIURL)
	fake.AddIssue(shop, 41, "Plan table")
	fake.SetBody(shop, 41, "Goal")
	fake.AddSubIssue(shop, 12, 41)
	start(t, server, leadSpec(t))
	testkit.WaitFor(t, func() bool { return storedBody(t, server, 41) == "Goal" })
	callTool := mcpCaller(t, dataDir)
	message, _ := sendMockups(t, server)
	waitForChatSession(t, server, leadChat, engine.LeadRole, func(session store.Session) bool {
		return session.EndedAt.Valid && slices.ContainsFunc(promptTexts(t, server, session.ID), func(prompt string) bool { return strings.Contains(prompt, "Mockups.") })
	})
	name := imageNames(message)[0]
	callTool("edit_issue_body", map[string]any{"repository": "owner/shop", "n": 41, "images": []string{name}})
	brief := "Ship loyalty plans.\n\nMockup: " + name
	fake.SetBody(shop, 12, brief)
	testkit.WaitFor(t, func() bool {
		return slices.ContainsFunc(workstreams(t, server), func(found workstream) bool { return found.Number == 12 && found.Brief == brief })
	})

	prompt := testkit.WaitForValue(t, func() (string, bool) {
		for _, session := range chatSessions(t, server, leadChat, engine.LeadRole) {
			for _, prompt := range promptTexts(t, server, session.ID) {
				if strings.Contains(prompt, "# Chat history") && strings.Contains(prompt, "[attachment 1:") {
					return prompt, true
				}
			}
		}
		return "", false
	})
	mark := name + " [attachment 1: " + assetFile(dataDir, fmt.Sprintf("chat-%d-0.png", message)) + "]"
	for _, want := range []string{"):\nMockups.\n[2 images: " + mark + ", " + imageNames(message)[1] + "]\n\n", "Mockup: " + mark} {
		if !strings.Contains(prompt, want) {
			t.Errorf("the prompt has no %q: %s", want, prompt)
		}
	}
}
