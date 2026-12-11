package engine_test

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

// operatorLead is a Lead that starts an Operator for a message of the Owner, and answers its report. The Lead and the
// Operator run on the same fake Harness, so the entries of the Operator are in the same script. The first prompt of a
// new chat session also has the Role prompt, so the newest prompt comes first in the script.
const operatorLead = `
[[prompts]]
when = "# Operator message"
reply = ["I have the Operator report."]

[[prompts]]
when = "Ping"
reply = ["Pong"]

[[prompts]]
when = "Start the operator"
call = { tool = "start_operator", arguments = { text = "Update the listings." } }
`

// operatorWork is an Operator that reports at once, and shows its directory.
const operatorWork = `
[[prompts]]
when = "You are an Operator"
reply = ["Updated 3 listings.\n"]
shell = "pwd"
`

// connectOperator starts a server with the Workstream #12 and a fake Harness that plays script for the Lead and for the
// Operator. It gives the data directory.
func connectOperator(t *testing.T, fake *testkit.FakeGitHub, script string) (*testserver.Server, string) {
	t.Helper()
	return connectOperatorWith(t, fake, script, func(*config.Config) {})
}

// connectOperatorWith is connectOperator with the config changed by adjust.
func connectOperatorWith(t *testing.T, fake *testkit.FakeGitHub, script string, adjust func(*config.Config)) (*testserver.Server, string) {
	t.Helper()
	fake.AddIssue(shop, 12, "Integrate loyalty plans")
	fake.AddLabel(shop, 12, "mobius:workstream", "owner")
	fake.SetBody(shop, 12, "Ship loyalty plans to all shops.")
	dataDir := t.TempDir()
	testkit.InstallFakeHarness(t, dataDir, "claude-agent-acp", imageReading+options+script)
	cfg := testserver.Config(t, dataDir)
	cfg.LeadIdleTimeout = 30 * time.Second
	adjust(cfg)
	server := startServerWith(t, fake, cfg, "")
	server.WaitForFirstPoll(t, shop)
	return server, dataDir
}

// operatorFolder gives the memory folder of the Operators of the Workstream #12.
func operatorFolder(dataDir string) string {
	return filepath.Join(dataDir, "operators", shop, "12")
}

// endedOperators waits until count Operator sessions ended, and gives them in start order.
func endedOperators(t *testing.T, server *testserver.Server, count int) []store.Session {
	t.Helper()
	return testkit.WaitForValue(t, func() ([]store.Session, bool) {
		sessions := roleSessions(t, server, engine.OperatorRole)
		return sessions, len(sessions) == count && !slices.ContainsFunc(sessions, func(session store.Session) bool { return !session.EndedAt.Valid })
	})
}

func TestAnOperatorRunsInItsFolderWithTheBriefTheMemoryAndTheTextAndItsReportGoesToTheLead(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := connectOperator(t, fake, operatorLead+operatorWork)
	folder := operatorFolder(dataDir)
	if err := os.MkdirAll(folder, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(folder, "MEMORY.md"), []byte("The directory has 40 listings.\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	sendChat(t, server, leadChat, "Start the operator.")

	session := endedOperators(t, server, 1)[0]
	if session.EndReason.String != "done" || session.Parent.Int64 != chatSessions(t, server, leadChat, engine.LeadRole)[0].ID {
		t.Errorf("session = %+v", session)
	}
	prompts := promptTexts(t, server, session.ID)
	if len(prompts) != 1 {
		t.Fatalf("prompts = %q", prompts)
	}
	for _, part := range []string{
		"You are an Operator",
		"Your report goes only to the Lead that started you.",
		"# Brief\n\nShip loyalty plans to all shops.\n",
		"# MEMORY.md\n\nThe directory has 40 listings.\n",
		"# Text\n\nUpdate the listings.",
	} {
		if !strings.Contains(prompts[0], part) {
			t.Errorf("%q is not in %s", part, prompts[0])
		}
	}
	report := reply(t, server, session.ID)
	if !strings.HasPrefix(report, "Updated 3 listings.\n") || !strings.Contains(report, "/operators/owner/shop/12\nexit 0") {
		t.Errorf("report = %q", report)
	}
	waitForLeadPrompt(t, server, fmt.Sprintf("# Operator message\n\nReport of the Operator %d:\n\n%s", session.ID, report))
	if want := fmt.Sprintf("Started the Operator %d. The report arrives later as an Operator message.", session.ID); !slices.ContainsFunc(leadCalls(t, server), func(call map[string]any) bool { return call["result"] == want }) {
		t.Errorf("calls = %+v", leadCalls(t, server))
	}
}

func TestTheReportOfAnOperatorHasTheFinalTextAfterALateFailedUpdateOfAnEarlierToolCall(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectOperator(t, fake, operatorLead+`
[[prompts]]
when = "You are an Operator"
updates = ['{"sessionUpdate": "tool_call", "toolCallId": "t1", "title": "Wait", "status": "pending"}']
reply = ["Updated 3 listings."]
updates_after_reply = ['{"sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "failed"}']
`)

	sendChat(t, server, leadChat, "Start the operator.")

	session := endedOperators(t, server, 1)[0]
	if report := reply(t, server, session.ID); report != "Updated 3 listings." {
		t.Errorf("report = %q", report)
	}
	waitForLeadPrompt(t, server, fmt.Sprintf("# Operator message\n\nReport of the Operator %d:\n\nUpdated 3 listings.", session.ID))
}

func TestAnOperatorMessageStaysOutOfTheChatAndTheReplyTextOfItsTurnGoesOnlyToTheTranscript(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectOperator(t, fake, operatorLead+operatorWork)
	sendChat(t, server, leadChat, "Start the operator.")
	session := endedOperators(t, server, 1)[0]
	waitForLeadPrompt(t, server, fmt.Sprintf("# Operator message\n\nReport of the Operator %d:", session.ID))

	sendChat(t, server, leadChat, "Ping")

	waitForChat(t, server, leadChat, "Lead", "Pong")
	lead := chatSessions(t, server, leadChat, engine.LeadRole)[0]
	if got := reply(t, server, lead.ID); !strings.Contains(got, "I have the Operator report.") {
		t.Errorf("Transcript reply = %q", got)
	}
	messages := chatView(t, server, leadChat).Messages
	if slices.ContainsFunc(messages, func(message store.ChatMessage) bool {
		return message.Author == "Operator" || strings.Contains(message.Text, "I have the Operator report.")
	}) {
		t.Errorf("messages = %+v", messages)
	}
	unread, err := server.Engine.UnreadChats(t.Context())
	if err != nil || len(unread) != 1 || unread[0].Count != int64(len(slices.DeleteFunc(messages, func(message store.ChatMessage) bool { return message.Author == "Owner" }))) {
		t.Errorf("unread = %+v, %v", unread, err)
	}
}

func TestAChatIsNotStoppableDuringTheTurnForAnOperatorMessage(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectOperator(t, fake, "[[prompts]]\nwhen = \"# Operator message\"\nhang = true\n"+operatorLead+operatorWork)
	sendChat(t, server, leadChat, "Start the operator.")
	session := endedOperators(t, server, 1)[0]
	waitForLeadPrompt(t, server, fmt.Sprintf("# Operator message\n\nReport of the Operator %d:", session.ID))

	if view := chatView(t, server, leadChat); !view.Writing || view.Stoppable {
		t.Errorf("writing = %v, stoppable = %v", view.Writing, view.Stoppable)
	}
}

func TestAFailedOperatorGivesTheFailureAsItsReport(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectOperator(t, fake, operatorLead+`
[[prompts]]
when = "You are an Operator"
error = { code = -32000, message = "The external system is down." }
`)

	sendChat(t, server, leadChat, "Start the operator.")

	session := endedOperators(t, server, 1)[0]
	if session.EndReason.String != "failed" {
		t.Errorf("session = %+v", session)
	}
	report := waitForLeadPrompt(t, server, fmt.Sprintf("# Operator message\n\nReport of the Operator %d:\n\nThe Operator %d failed: ", session.ID, session.ID))
	if !strings.Contains(report, "The external system is down.") {
		t.Errorf("report = %q", report)
	}
}

func TestTheMemoryFolderStaysAfterAnOperatorAndTheNextOperatorGetsItsMemory(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := connectOperator(t, fake, `
[[prompts]]
when = "# Operator message"
reply = ["I have the Operator report."]

[[prompts]]
when = "Start the second"
call = { tool = "start_operator", arguments = { text = "Do the second job." } }

[[prompts]]
when = "Start the first"
call = { tool = "start_operator", arguments = { text = "Do the first job." } }

[[prompts]]
when = "Do the second job."
reply = ["Second done.\n"]

[[prompts]]
when = "Do the first job."
reply = ["First done.\n"]
shell = "printf 'The sitemap is /sitemap.xml.\\n' > MEMORY.md"
`)

	sendChat(t, server, leadChat, "Start the first.")

	first := endedOperators(t, server, 1)[0]
	memory, err := os.ReadFile(filepath.Join(operatorFolder(dataDir), "MEMORY.md"))
	if err != nil || string(memory) != "The sitemap is /sitemap.xml.\n" {
		t.Errorf("MEMORY.md = %q, %v", memory, err)
	}
	if prompt := promptTexts(t, server, first.ID)[0]; strings.Contains(prompt, "# MEMORY.md") {
		t.Errorf("the first prompt has a memory section: %s", prompt)
	}
	waitForLeadPrompt(t, server, fmt.Sprintf("# Operator message\n\nReport of the Operator %d:", first.ID))

	sendChat(t, server, leadChat, "Start the second.")

	second := endedOperators(t, server, 2)[1]
	if want := "# MEMORY.md\n\nThe sitemap is /sitemap.xml.\n\n# Text\n\nDo the second job."; !strings.Contains(promptTexts(t, server, second.ID)[0], want) {
		t.Errorf("prompt = %s", promptTexts(t, server, second.ID)[0])
	}
}

// The end of a session frees the drain count, and the chat refuses a message after the seal. Thus the report of a
// done, failed or hung Operator must be in the chat before its session ends.
func TestTheReportOfAnOperatorIsInTheChatBeforeItsSessionEnds(t *testing.T) {
	t.Parallel()
	for _, c := range []struct{ name, operator string }{
		{"done", operatorWork},
		{"failed", "\n[[prompts]]\nwhen = \"You are an Operator\"\nerror = { code = -32000, message = \"The external system is down.\" }\n"},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			fake := testkit.NewFakeGitHub(t)
			server, _ := connectOperator(t, fake, operatorLead+c.operator)
			sendChat(t, server, leadChat, "Start the operator.")
			session := endedOperators(t, server, 1)[0]

			var posted string
			if err := server.DB.QueryRow("SELECT time FROM chat_messages WHERE author = 'Operator'").Scan(&posted); err != nil {
				t.Fatal(err)
			}
			postedAt, err := time.Parse(time.RFC3339Nano, posted)
			if err != nil {
				t.Fatal(err)
			}
			endedAt, err := time.Parse(time.RFC3339Nano, session.EndedAt.String)
			if err != nil {
				t.Fatal(err)
			}
			if !postedAt.Before(endedAt) {
				t.Errorf("the report came at %s, the session ended at %s", posted, session.EndedAt.String)
			}
		})
	}
}

func TestTheCloseOfAWorkstreamStopsARunningOperatorWithNoReport(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectOperator(t, fake, operatorLead+`
[[prompts]]
when = "You are an Operator"
reply = ["Looking."]
hang = true
`)
	sendChat(t, server, leadChat, "Start the operator.")
	testkit.WaitFor(t, func() bool {
		sessions := roleSessions(t, server, engine.OperatorRole)
		return len(sessions) == 1 && len(promptTexts(t, server, sessions[0].ID)) == 1
	})

	if _, err := server.Engine.CloseWorkstreamWontDo(t.Context(), shop, 12); err != nil {
		t.Fatal(err)
	}

	session := endedOperators(t, server, 1)[0]
	if session.EndReason.String != "stopped" {
		t.Errorf("session = %+v", session)
	}
	var count int
	if err := server.DB.QueryRow("SELECT count(*) FROM chat_messages WHERE author = 'Operator'").Scan(&count); err != nil || count != 0 {
		t.Errorf("Operator messages = %d, %v", count, err)
	}
}

// recurringOperatorLead is a Lead that starts an Operator for the recurring task 1 or for the recurring task 99.
const recurringOperatorLead = `
[[prompts]]
when = "Start with the missing task"
call = { tool = "start_operator", arguments = { text = "Update the listings.", recurring_task = 99 } }

[[prompts]]
when = "Start with the recurring task"
call = { tool = "start_operator", arguments = { text = "Update the listings.", recurring_task = 1 } }
`

func TestAnOperatorWithARecurringTaskGetsItsDirectoryAndTheRulesBeforeTheTextAndStaysInItsOwnFolder(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := connectOperator(t, fake, operatorLead+recurringOperatorLead+operatorWork)
	task := addRecurringTask(t, server, hourly, planCheck)
	if task.ID != 1 {
		t.Fatalf("task id = %d", task.ID)
	}

	sendChat(t, server, leadChat, "Start with the recurring task.")

	session := endedOperators(t, server, 1)[0]
	prompts := promptTexts(t, server, session.ID)
	if len(prompts) != 1 {
		t.Fatalf("prompts = %q", prompts)
	}
	want := "# Directory of the recurring task" + directoryText(dataDir, task.ID) + "\n\n# Text\n\nUpdate the listings."
	if !strings.Contains(prompts[0], want) {
		t.Errorf("%q is not in %s", want, prompts[0])
	}
	if info, err := os.Stat(filepath.Join(dataDir, "recurring", itoa(task.ID))); err != nil || !info.IsDir() {
		t.Errorf("directory of the recurring task: %v, %v", info, err)
	}
	if report := reply(t, server, session.ID); !strings.Contains(report, "/operators/owner/shop/12\nexit 0") {
		t.Errorf("report = %q", report)
	}
}

func TestAnOperatorWithNoRecurringTaskGetsNoDirectorySection(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := connectOperator(t, fake, operatorLead+operatorWork)
	addRecurringTask(t, server, hourly, planCheck)

	sendChat(t, server, leadChat, "Start the operator.")

	session := endedOperators(t, server, 1)[0]
	prompts := promptTexts(t, server, session.ID)
	if len(prompts) != 1 || strings.Contains(prompts[0], "# Directory of the recurring task") || !strings.Contains(prompts[0], "\n\n# Text\n\nUpdate the listings.") {
		t.Errorf("prompts = %q", prompts)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "recurring")); !os.IsNotExist(err) {
		t.Errorf("recurring directory: %v", err)
	}
}

func TestStartOperatorRefusesTheIdOfARecurringTaskOfAnotherWorkstreamAndAnUnknownId(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddIssue(shop, 13, "Improve the checkout")
	fake.AddLabel(shop, 13, "mobius:workstream", "owner")
	server, dataDir := connectOperator(t, fake, operatorLead+recurringOperatorLead+operatorWork)
	waitForCopy(t, server, shop, 13)
	other, err := server.Engine.AddRecurringTask(t.Context(), shop, 13, hourly, planCheck, 0)
	if err != nil || other.ID != 1 {
		t.Fatalf("task = %+v, %v", other, err)
	}

	sendChat(t, server, leadChat, "Start with the recurring task.")
	sendChat(t, server, leadChat, "Start with the missing task.")

	calls := testkit.WaitForValue(t, func() ([]map[string]any, bool) {
		calls := leadCalls(t, server)
		return calls, len(calls) == 2
	})
	for i, want := range []string{"The Workstream has no recurring task 1.", "The Workstream has no recurring task 99."} {
		if calls[i]["tool"] != "start_operator" || calls[i]["error"] != want {
			t.Errorf("call %d = %+v, want the error %q", i, calls[i], want)
		}
	}
	if sessions := roleSessions(t, server, engine.OperatorRole); len(sessions) != 0 {
		t.Errorf("Operators = %+v", sessions)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "recurring")); !os.IsNotExist(err) {
		t.Errorf("recurring directory: %v", err)
	}
}

func TestTheDrainRefusesANewOperator(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectOperator(t, fake, operatorLead+operatorWork)
	if end := <-startDrain(t, server); end != "drained" {
		t.Fatalf("end = %s", end)
	}
	defer cancelDrain(t, server)

	sendChat(t, server, leadChat, "Start the operator.")

	call := testkit.WaitForValue(t, func() (map[string]any, bool) {
		calls := leadCalls(t, server)
		if len(calls) == 0 {
			return nil, false
		}
		return calls[0], true
	})
	if call["tool"] != "start_operator" || call["error"] != "Mobius prepares an upgrade, so no Operator starts now." {
		t.Errorf("call = %+v", call)
	}
	if sessions := roleSessions(t, server, engine.OperatorRole); len(sessions) != 0 {
		t.Errorf("Operators = %+v", sessions)
	}
}

func TestAnOperatorSettingOfAWorkstreamGivesItsOperatorTheSettingAndTheRoleBindingOtherwise(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectOperator(t, fake, operatorLead+operatorWork)

	sendChat(t, server, leadChat, "Start the operator.")
	first := endedOperators(t, server, 1)[0]
	setBinding(t, server, "operator", 12, config.ClaudeCode, "haiku", "low")
	sendChat(t, server, leadChat, "Start the operator again.")

	second := endedOperators(t, server, 2)[1]
	requireBinding(t, first, "claude-code", "sonnet", "medium")
	requireBinding(t, second, "claude-code", "haiku", "low")
	requireNext(t, server, "operator", shop, 12, engine.LevelWorkstream, "claude-code", "haiku", "low")
}

func TestAnOperatorSettingChangesNoOtherWorkstreamAndNoOtherRoleOfItsWorkstream(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddIssue(shop, 13, "Improve the checkout")
	fake.AddLabel(shop, 13, "mobius:workstream", "owner")
	server, _ := connectOperator(t, fake, operatorLead+operatorWork)
	waitForCopy(t, server, shop, 13)

	setBinding(t, server, "operator", 12, config.ClaudeCode, "haiku", "low")

	requireNext(t, server, "operator", shop, 12, engine.LevelWorkstream, "claude-code", "haiku", "low")
	requireNext(t, server, "operator", shop, 13, engine.LevelRole, "claude-code", "sonnet", "medium")
	requireNext(t, server, "lead", shop, 12, engine.LevelRole, "claude-code", "opus", "high")
	requireNext(t, server, "implementer", shop, 12, engine.LevelRole, "devin", "swe-1.5", "high")
}

func TestAnOperatorSettingIsRefusedForATaskIssue(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectOperator(t, fake, operatorLead+operatorWork)
	addCopiedTask(t, server, fake, 41)

	err := server.Engine.SetIssueBinding(t.Context(), "operator", shop, 41, config.ClaudeCode, "haiku", "low")

	if !engine.Refused(err) || !strings.Contains(err.Error(), "is not a Workstream issue.") {
		t.Errorf("err = %v, want a refusal that the issue is not a Workstream issue", err)
	}
}

// operatorLeadOfMessages is operatorLead with a message of the Owner that sends the Operator 2 a message. The Lead is
// the session 1, and the first Operator is the session 2.
const operatorLeadOfMessages = `
[[prompts]]
when = "Message to the operator"
call = { tool = "send_message", arguments = { id = 2, text = "Update the categories too." } }
` + operatorLead

// hangingOperator is an Operator that hangs on its text, and answers new details.
const hangingOperator = `
[[prompts]]
when = "You are an Operator"
reply = ["Working."]
hang = true

[[prompts]]
when = "The Owner gave new details"
reply = ["Updated 3 listings and 2 categories.\n"]
`

func TestSendMessageToAnOperatorGivesTheMessageAsTheNextPromptAndTheReportOfTheNewTurn(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectOperator(t, fake, operatorLeadOfMessages+hangingOperator)
	sendChat(t, server, leadChat, "Start the operator.")
	testkit.WaitFor(t, func() bool {
		sessions := roleSessions(t, server, engine.OperatorRole)
		return len(sessions) == 1 && reply(t, server, sessions[0].ID) == "Working."
	})

	sendChat(t, server, leadChat, "Message to the operator.")

	session := endedOperators(t, server, 1)[0]
	if session.ID != 2 || session.EndReason.String != "done" {
		t.Errorf("session = %+v", session)
	}
	prompts := promptTexts(t, server, session.ID)
	if len(prompts) != 2 {
		t.Fatalf("prompts = %q", prompts)
	}
	if want := "The Owner gave new details for the work. They replace the old text where they differ.\n\nUpdate the categories too."; prompts[1] != want {
		t.Errorf("prompt = %q", prompts[1])
	}
	waitForLeadPrompt(t, server, "# Operator message\n\nReport of the Operator 2:\n\nUpdated 3 listings and 2 categories.\n")
	if !slices.ContainsFunc(leadCalls(t, server), func(call map[string]any) bool { return call["result"] == "Sent the details to the Operator 2." }) {
		t.Errorf("calls = %+v", leadCalls(t, server))
	}
}

func TestSendMessageRefusesAnOperatorOfAnotherWorkstream(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddIssue(shop, 20, "Add coupons")
	fake.AddLabel(shop, 20, "mobius:workstream", "owner")
	server, _ := connectOperator(t, fake, operatorLeadOfMessages+hangingOperator)
	other := engine.ChatKey{Organization: "owner", Repository: shop, Workstream: 20}
	sendChat(t, server, other, "Start the operator.")
	foreign := waitForChatSession(t, server, other, engine.OperatorRole, func(session store.Session) bool { return reply(t, server, session.ID) == "Working." })
	if foreign.ID != 2 {
		t.Fatalf("foreign = %+v", foreign)
	}

	sendChat(t, server, leadChat, "Message to the operator.")

	testkit.WaitFor(t, func() bool {
		return slices.ContainsFunc(leadCalls(t, server), func(call map[string]any) bool {
			return call["error"] == "No Researcher or Operator 2 of this Workstream runs now."
		})
	})
	if session := chatSessions(t, server, other, engine.OperatorRole)[0]; session.EndedAt.Valid {
		t.Errorf("session = %+v", session)
	}
}
