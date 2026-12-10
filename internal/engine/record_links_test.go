package engine_test

import (
	"fmt"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

type apiLink struct {
	Text       string `json:"text"`
	Kind       string `json:"kind"`
	Repository string `json:"repository"`
	Number     int64  `json:"number"`
	Name       string `json:"name"`
}

type linkedRecord struct {
	Text  string
	Links []apiLink
}

// linkedRecords gives the Record messages of the chat of key as the chat route gives them. A link text must occur in the
// message text.
func linkedRecords(t *testing.T, server *testserver.Server, key engine.ChatKey) []linkedRecord {
	t.Helper()
	return linkedMessages(t, server, key, "Record")
}

// linkedMessages gives the messages of the author in the chat of key as linkedRecords gives the Record messages.
func linkedMessages(t *testing.T, server *testserver.Server, key engine.ChatKey, author string) []linkedRecord {
	t.Helper()
	chat := apiData[struct {
		Messages []struct {
			Author string    `json:"author"`
			Text   string    `json:"text"`
			Links  []apiLink `json:"links"`
		} `json:"messages"`
	}](t, server, fmt.Sprintf("/api/chat?organization=%s&repository=%s&workstream=%d", key.Organization, key.Repository, key.Workstream))
	var found []linkedRecord
	for _, message := range chat.Messages {
		if message.Author != author {
			continue
		}
		for _, link := range message.Links {
			if !strings.Contains(message.Text, link.Text) {
				t.Errorf("the link text %q is not in the record %q", link.Text, message.Text)
			}
		}
		found = append(found, linkedRecord{message.Text, message.Links})
	}
	return found
}

func requireLinkedRecords(t *testing.T, server *testserver.Server, key engine.ChatKey, want ...linkedRecord) {
	t.Helper()
	var got []linkedRecord
	testkit.WaitFor(t, func() bool {
		got = slices.DeleteFunc(linkedRecords(t, server, key), func(record linkedRecord) bool { return strings.HasPrefix(record.Text, "@owner started ") })
		return len(got) == len(want)
	})
	for i := range want {
		if got[i].Text != want[i].Text || !slices.Equal(got[i].Links, want[i].Links) {
			t.Errorf("record %d = %+v, want %+v", i, got[i], want[i])
		}
	}
}

func TestTheRecordOfTheStartOfATaskLinksTheTask(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddUserCode(testkit.AppID, "user-code", "owner")
	addWorkstream(fake)
	fake.AddLabel(shop, 41, "mobius:triage", testkit.AppSlug+"[bot]")
	server := startCopiedWithLead(t, fake)
	authorize(t, server)

	if status, body := send(t, server, http.MethodPost, "/api/repositories/owner/shop/issues/41/start", ""); status != http.StatusOK {
		t.Fatalf("status = %d: %s", status, body)
	}

	requireLinkedRecords(t, server, leadChat, linkedRecord{
		"You started #41 Add plan model.",
		[]apiLink{{Text: "#41 Add plan model", Kind: "task", Repository: shop, Number: 41}},
	})
}

func TestTheRecordOfTheMergeLinksThePullRequest(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, item := readyToMerge(t, fake, "")
	fake.SetTitle(shop, 42, "Store the plan model")

	if status, body := merge(t, server, item.ID); status != http.StatusOK {
		t.Fatalf("status = %d: %s", status, body)
	}

	requireLinkedRecords(t, server, leadChat, linkedRecord{
		"You started the merge of PR #42 Store the plan model.",
		[]apiLink{{Text: "PR #42 Store the plan model", Kind: "pull_request", Repository: shop, Number: 42}},
	})
}

func TestTheRecordOfTheDismissOfAnItemOfAPullRequestNamesTheItemAndLinksThePullRequest(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, item := readyToMerge(t, fake, "")

	if status, body := dismissItem(t, server, item.ID); status != http.StatusOK {
		t.Fatalf("status = %d: %s", status, body)
	}

	requireLinkedRecords(t, server, leadChat, linkedRecord{
		`You dismissed "Add plan model" of PR #42 Add plan model.`,
		[]apiLink{{Text: "PR #42 Add plan model", Kind: "pull_request", Repository: shop, Number: 42}},
	})
}

func TestTheRecordOfTheCloseOfAWorkstreamLinksTheWorkstream(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	addLiveTask(fake)
	server := startWithLiveTask(t, fake)
	fake.CloseIssue(shop, 41)
	testkit.WaitFor(t, func() bool { return workstreams(t, server)[0].AllTasksClosed })

	if status, body := complete(t, server, 12); status != http.StatusOK {
		t.Fatalf("status = %d: %s", status, body)
	}

	requireLinkedRecords(t, server, leadChat, linkedRecord{
		"You closed the Workstream #12 Integrate loyalty plans.",
		[]apiLink{{Text: "#12 Integrate loyalty plans", Kind: "workstream", Repository: shop, Number: 12}},
	})
}

func TestTheRecordOfARecurringTaskLinksTheTaskAndNamesItWithTheFirstLineOfItsText(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, "[[prompts]]\nreply = [\"Seen\"]\n")
	task := addRecurringTask(t, server, weekdays, weekdaysText)

	if status, text := putPaused(t, server, task.ID, true); status != http.StatusOK {
		t.Fatalf("status = %d: %s", status, text)
	}

	requireLinkedRecords(t, server, leadChat, linkedRecord{
		"You paused the recurring task Check the plans.",
		[]apiLink{{Text: "Check the plans.", Kind: "recurring", Number: task.ID}},
	})
}

func TestTheRecordOfARoleChangeLinksTheRole(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), usageTurn)

	if status, text := sendRole(t, server, "lead", leadOpus); status != http.StatusOK {
		t.Fatalf("status = %d: %s", status, text)
	}

	requireLinkedRecords(t, server, coordinatorChat, linkedRecord{
		"You set the Role Lead to claude-code, opus, effort high, max 8.",
		[]apiLink{{Text: "Lead", Kind: "role", Name: "lead"}},
	})
}

func TestTheRecordOfAnImplementerBindingLinksTheRoleImplementer(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), usageTurn)

	_, record, err := server.Engine.AddImplementerBinding(t.Context(), config.RoleBinding{Harness: config.ClaudeCode, Model: "sonnet", Effort: "high", Max: 1})
	if err != nil {
		t.Fatal(err)
	}

	server.Engine.AddRecord(t.Context(), record)

	requireLinkedRecords(t, server, coordinatorChat, linkedRecord{
		"You added the Implementer binding claude-code, sonnet, effort high, max 1.",
		[]apiLink{{Text: "Implementer binding", Kind: "role", Name: "implementer"}},
	})
}

func TestTheRecordOfAnMCPServerLinksTheServer(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), usageTurn)
	body := `{"name":"files","kind":"stdio","command":"files-server","args":[],"env":[]}`

	if status, text := send(t, server, http.MethodPost, "/api/organizations/owner/mcp-servers", body); status != http.StatusCreated {
		t.Fatalf("status = %d: %s", status, text)
	}

	requireLinkedRecords(t, server, coordinatorChat, linkedRecord{
		"You added the MCP server files.",
		[]apiLink{{Text: "files", Kind: "mcp_server", Name: "files"}},
	})
}

// Serial: upgradeServer changes the environment.
func TestTheRecordOfAToolUpgradeSwitchLinksTheCheckup(t *testing.T) {
	prefix := t.TempDir()
	program := filepath.Join(prefix, "lib", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js")
	server, _, _ := upgradeServer(t, prefix, "#!/bin/sh\nexit 0\n", program)
	_, record, err := server.Engine.SetToolAutoUpgrade(t.Context(), upgradePackage, true)
	if err != nil {
		t.Fatal(err)
	}

	server.Engine.AddRecord(t.Context(), record)

	requireLinkedRecords(t, server, engine.ChatKey{Organization: "owner"}, linkedRecord{
		"You turned Auto-upgrade of dsh on.",
		[]apiLink{{Text: "dsh", Kind: "checkup"}},
	})
}

func TestARecordOfADrainHasNoLink(t *testing.T) {
	t.Parallel()
	server := startWithTasks(t, testkit.NewFakeGitHub(t))
	t.Cleanup(func() { server.Engine.CancelDrain() })

	if status, text := send(t, server, http.MethodPost, "/api/drain", ""); status != http.StatusOK {
		t.Fatalf("POST: status %d: %s", status, text)
	}

	requireLinkedRecords(t, server, coordinatorChat, linkedRecord{Text: "You turned on the drain."})
}
