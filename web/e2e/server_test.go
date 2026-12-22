// Package e2e holds the Playwright tests of the UI and the server that they test.
package e2e

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io/fs"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
	"github.com/Mobius-Toolkit/Mobius/web"
)

func TestMain(m *testing.M) {
	testkit.Main(m)
}

// script is the fake agent of each Harness. It has the parts scriptOptions, scriptHead, scriptBody and scriptTail, and
// the rules of briefCalls, ownerAnswers and ownerCalls between them. The options have the models and the efforts of the Role bindings of
// testserver.Config. The first rule whose text is in the prompt answers the prompt, so a rule of a chat message comes
// before the rule of each earlier event or message that the first prompt of a new session also holds. The Implementer
// of #41 works until the server stops. The Lead turn of each move_task and of each manual run of a recurring task
// does not end, so its session runs until the close of its Workstream.
const scriptOptions = `
[options]
model = ["sonnet", "opus", "haiku", "swe-1.5", "gemini-3-pro"]
thought_level = ["low", "medium", "high"]
mode = ["default", "bypassPermissions", "yolo"]

[efforts]
sonnet = ["low", "medium", "high"]
opus = ["low", "medium", "high"]
haiku = ["low"]
"swe-1.5" = ["high"]
"gemini-3-pro" = ["low", "medium", "high"]

`

const scriptHead = `[[prompts]]
when = "ready for Lead approval of #85"
shell = "true"

[[prompts]]
when = "dispatch of #85"
call = { tool = "start_implementer", arguments = { repository = "plants/garden", n = 85, instructions = "Water the new beds." } }

[[prompts]]
when = "Water the new beds."
shell = '''echo water > beds.txt && /usr/bin/git add beds.txt && /usr/bin/git commit -q -m "Water the new beds $(basename $PWD)"'''

[[prompts]]
when = "You are the Reviewer"
shell = "true"

[[prompts]]
when = "# Approval message"

[[prompts]]
when = "Message of the Coordinator, approved by the Owner"
reply = ["The Lead has the message."]

`

const scriptBody = `[[prompts]]
when = "the Owner started the recurring task"
hang = true

[[prompts]]
when = "Which lilies sell best?"
reply = ["Pink lilies sell best."]
busy = "3s"

[[prompts]]
when = "Which poppies sell best?"
reply = ["Orange poppies sell best."]
busy = "3s"

[[prompts]]
when = "Which daisies sell best?"
reply = ["White daisies sell best."]
busy = "2s"

[[prompts]]
when = "Which tulips sell best?"
reply = ["Yellow tulips sell best."]
busy = "2s"

[[prompts]]
when = "What is the state of the plans?"
reply = ["The Implementer works on #41. #42 and #45 wait for your decision."]

[[prompts]]
when = "Which roses sell best?"
reply = ["Red roses sell best."]

[[prompts]]
when = "Move #52 to the Workstream #20."
call = { tool = "move_task", arguments = { repository = "plants/garden", n = 52, workstream = 20 } }
hang = true

[[prompts]]
when = "Move #57 to the Workstream #20."
call = { tool = "move_task", arguments = { repository = "plants/garden", n = 57, workstream = 20 } }
hang = true

[[prompts]]
when = "Move #8 to the Workstream."
call = { tool = "move_issue", arguments = { repository = "owner/shop", n = 8, workstream = 12 } }

[[prompts]]
when = "Create the phone Workstream."
call = { tool = "create_workstream", arguments = { title = "Phone plans", brief = "Plans for the phone." } }

[[prompts]]
when = "Move #7 to the Workstream."
call = { tool = "move_issue", arguments = { repository = "owner/shop", n = 7, workstream = 12 } }

[[prompts]]
when = "Create the desktop Workstream."
call = { tool = "create_workstream", arguments = { title = "Desktop plans", brief = "Plans for the desktop." } }

[[prompts]]
when = "Start a Workstream for gift cards."
reply = ["Title: Gift cards\n\nBrief: Sell gift cards in the shop."]

[[prompts]]
when = "dispatch of #45"
call = { tool = "tell_owner", arguments = { text = "#45 needs a decision: one seat limit for each plan, or one for all plans?" } }
later = { after = "100ms", call = { tool = "ask", arguments = { repository = "owner/shop", n = 12, text = "#45 needs a decision: one seat limit for each plan, or one for all plans?" } } }

[[prompts]]
when = "Save in the Workstream memory"

`

const scriptTail = `[[prompts]]
updates = ['{"sessionUpdate": "tool_call", "toolCallId": "read", "title": "Read internal/plans/plan.go", "kind": "read", "status": "completed"}']
reply = ["The plan prices are in cents now."]
hang = true
`

// ownerCalls are the Owner messages that the fake Coordinator answers with a tool call. The first prompt of a session
// has the chat history, which holds the earlier messages, and then the heading of the Owner message and the text. A
// later prompt of the session is only the text. Thus the rules with the heading come first, and the rules with the
// text only come after the other rules of the chat messages.
var ownerCalls = []struct{ message, tool, arguments string }{
	{"Draft the Workstream for gift cards.", "create_workstream", `{ title = "Gift cards", labels = ["mobius:maintenance", "mobius:evergreen"], brief = "## Goal\n\nLet customers buy a gift card in the shop and pay with it at the checkout. A gift card has a code, a balance and an end date.\n\n## Today\n\n- The shop has only the payment by card.\n- The checkout has no field for a code.\n- The balance of a customer is not stored.\n\n## Scope\n\n- Add the table gift_cards with the code, the balance in cents and the end date.\n- Add the page where a customer buys a gift card and gets the code by e-mail.\n- Add the field for a code at the checkout. The balance pays the order before the card does.\n\n## Limits\n\n- Do not change the payment by card.\n- Do not add a refund of a gift card.\n- Follow AGENTS.md: write the migration as a new file.\n\n## Done\n\n- A Go test: a customer buys a gift card and the table has the balance.\n- A Go test: an order that is larger than the balance charges the card for the rest.\n- A Playwright test buys a gift card and pays an order with its code." }`},
	{"Draft the Workstream for tea.", "create_workstream", `{ title = "Tea", labels = [], brief = "Sell tea in the shop." }`},
	{"Draft the Workstream for the hourly backup.", "create_workstream", `{ title = "` + waitingTitle + `", labels = [], brief = "Back up the Mobius database each hour." }`},
	{"Tell the Lead of #14 to keep the prices in cents.", "message_lead", `{ workstream = 14, text = "The Owner decided that the prices stay in cents.\n\nChange the price column of the plan table to an integer. Write the migration as a new file, and keep the old column until the next release.\n\nTell the Owner when the pull request is ready." }`},
	{"Tell the Lead of #14 to drop the old price column.", "message_lead", `{ workstream = 14, text = "Drop the old price column of the plan table after the migration of #12.\n\nWait until that migration is in the main branch." }`},
	{"Tell the Lead of #14 to add a price history.", "message_lead", `{ workstream = 14, text = "Add a history of the plan prices." }`},
	{"Tell the Lead of #14 to add a price history table.", "message_lead", `{ workstream = 14, text = "Add a table with the history of the plan prices." }`},
	{"Tell the Lead of #9999 to stop.", "message_lead", `{ workstream = 9999, text = "Stop the work." }`},
	{"Ask which store and which checks.", "ask", `{ text = "The shop needs a store for the plans.", questions = [ { text = "Which store?", multiple = false, options = [ { title = "SQLite", details = "One file, no server." }, { title = "Postgres", details = "A server that many writers share." } ] }, { text = "Which checks?", multiple = true, options = [ { title = "Lint", details = "Finds faults of the style." }, { title = "Tests", details = "Runs the Go tests." }, { title = "Types", details = "Checks the TypeScript types." } ] } ] }`},
	{"Ask whether to draft the Workstream.", "ask", `{ text = "Should I draft the Workstream now?" }`},
}

// briefCalls are the Owner messages that the fake Lead of owner/shop#14 answers with a tool call. The first prompt of a
// new Lead session has the chat history, which holds the text of the earlier events, and then the heading of the Owner
// message and the text. A later prompt of an open session is only the text. Thus the rules with the heading come
// first, and the rules with the text only come after the other rules of the chat messages.
var briefCalls = []struct{ message, tool, arguments string }{
	{"Edit the Brief of the Lead of #14.", "edit_workstream", `{ brief = "**Goal**\nLet customers renew a plan two months early.\n\n**Scope**\n- Add a button to the renewal page.\n\n**Limits**\n- Do not change the price of a plan.\n- Do not remove the old renewal page.", reason = "The Owner wants a longer time to renew." }`},
	{"Edit the Brief table of the Lead of #14.", "edit_workstream", `{ brief = "**Goal**\nShow a table.\n\n| Plan | Months |\n| --- | --- |\n| Basic | two |\n| Extra | three |", reason = "The Owner wants a table." }`},
	{"Edit the Brief rule of the Lead of #14.", "edit_workstream", `{ brief = "**Goal**\nShow a rule.\n\n---\n\nKeep text.", reason = "The Owner wants a rule." }`},
	{"Tell the Lead of #12 to wait for the migration.", "message_lead", `{ workstream = 12, text = "Wait for the migration of #14 before you start the price table." }`},
	{"Close the question about the renewals.", "close_question", `{ repository = "owner/shop", n = 14, answer = "Two months." }`},
	{"Ask the Owner about the renewals.", "ask", `{ repository = "owner/shop", n = 14, text = "How many months early can a customer renew?" }`},
	{"Change the recurring task of the Lead of #14.", "update_recurring_task", `{ id = 3, cron = "0 10 * * 1-5", text = "Check these every morning:\n\n- the open pull requests\n- the failed checks and the old branches\n- the pages of <chain name>\n\nTell me which ones wait for a review." }`},
	{"Delete the recurring task of the Lead of #14.", "delete_recurring_task", `{ id = 3 }`},
	{"Rename the Workstream of the Lead of #14.", "edit_workstream", `{ title = "Faster renewals", reason = "The Owner wants a shorter name." }`},
	{"Restore the Brief of the Lead of #14.", "edit_workstream", `{ brief = "**Goal**\nLet customers renew a plan one month early.\n\n**Scope**\n- Add a button to the renewal page.\n- Send a mail after the renewal.\n\n**Limits**\n- Do not change the price of a plan.", reason = "The Owner wants the old Brief." }`},
}

// ownerAnswers are the answers of the Owner from the Inbox to the questions of the fake Coordinator.
var ownerAnswers = []struct{ question, text string }{
	{"Which store?", "Which store?"},
	{"Which store?", "Keep the old data."},
	{"Should I draft the Workstream now?", "Yes, draft it now."},
}

func ownerAnswerRules(heading string) string {
	var rules strings.Builder
	for _, answer := range ownerAnswers {
		card := fmt.Sprintf("Inbox item: %s\nReason: The Coordinator asks a question\n\n", answer.question)
		fmt.Fprintf(&rules, "[[prompts]]\nwhen = %q\nreply = [\"The answer is noted.\"]\n\n", heading+card+answer.text)
	}
	return rules.String()
}

// withdrawRules are the rules of the Owner message that makes the fake Coordinator withdraw its open question. The
// shell asks the server for the ID of that question. The curl on the PATH is a fake program of the Checkup tools.
func withdrawRules(heading string) string {
	return fmt.Sprintf("[[prompts]]\nwhen = %q\nshell = %q\ncall = { tool = \"withdraw\", arguments = { id = \"{shell}\" } }\n\n",
		heading+"Withdraw the question about the draft.", "/usr/bin/curl -s http://$MOBIUS_E2E_ADDR/e2e/open-question")
}

func briefCallRules(heading string) string {
	var rules strings.Builder
	for _, call := range briefCalls {
		fmt.Fprintf(&rules, "[[prompts]]\nwhen = %q\ncall = { tool = %q, arguments = %s }\n\n", heading+call.message, call.tool, call.arguments)
	}
	return rules.String()
}

func ownerCallRules(heading string) string {
	var rules strings.Builder
	for _, call := range ownerCalls {
		fmt.Fprintf(&rules, "[[prompts]]\nwhen = %q\ncall = { tool = %q, arguments = %s }\n\n", heading+call.message, call.tool, call.arguments)
	}
	return rules.String()
}

var script = scriptOptions + briefCallRules("# Owner message\n\n") + scriptHead + ownerAnswerRules("# Owner message\n\n") + ownerCallRules("# Owner message\n\n") + withdrawRules("# Owner message\n\n") + scriptBody +
	ownerCallRules("") + withdrawRules("") + ownerAnswerRules("") + briefCallRules("") + scriptTail

// waitingTitle is the title of the Workstream of owner/shop that has no number. The fake GitHub refuses each create of its issue.
const waitingTitle = "Hourly backup of the Mobius database"

// question is the first Owner message of the Lead chat of owner/shop#12. The wide code block and the wide table
// scroll inside the message.
const question = "What is the state of the plans? The full report is at " +
	"https://example.com/reports/loyalty/plans/every-customer-segment-and-billing-period.\n\n" +
	"```text\n" +
	`summary = [{ plan: "standard", seats: 10, price_per_seat: 100, discount_code: "SPRING-SALE-EXTRA-LONG-2026", renewal: "monthly" }]` + "\n" +
	"```\n\n" +
	"| Plan | Seats | Price per seat | Discount code | Region | Renewal |\n" +
	"| --- | --- | --- | --- | --- | --- |\n" +
	"| Standard | 10 | $100 | SPRING-SALE-EXTRA-LONG-2026 | Worldwide | Monthly |\n" +
	"| Extended | 40 | $80 | AUTUMN-SALE-EXTRA-LONG-2026 | Europe | Yearly |"

// TestServer serves the built UI and the API at the address in MOBIUS_E2E_ADDR until
// SIGINT or SIGTERM. The server has a new database and a fake GitHub with the
// accounts "owner" and "plants". The test screenshots creates the Apps on the GitHub page. The repositories come after
// the second App, so that test sees the first App with no organization. With MOBIUS_E2E_APPS=1, the server stores both
// Apps itself. GET /e2e/ready answers 503 until the fixture is complete, and then 200.
//
// After the first poll of both repositories, a dispatch of #45 gives an Inbox item, and the Owner writes to the
// Lead chats of owner/shop#12 and plants/garden#12 and to the Coordinator chats of owner and plants. Each chat session ends before
// the next step. Then an Implementer and a Lead run, a drain waits for them, and the drain holds a second
// Implementer. The parent of the first Implementer is a Lead session that ended. Release v0.1.4 of Mobius is newer
// than this server. The table of the pauses has a row of antigravity. The Curator of a repository uses
// antigravity too, so it waits for the pause. A Curator starts after 10 ended sessions of a repository. Fewer
// sessions have ended when the screenshots test takes its screenshots, so no Curator session shows in them. The tools
// of the Checkup page have fixed paths and versions, and tar gives no
// version.
//
// PUT and DELETE /e2e/tasks/owner/shop/30/antigravity give and take away an Implementer setting that uses antigravity.
// The task owner/shop#30 then shows in the pause list of antigravity in owner. The task panel of owner/shop#12 shows
// the setting of each task, so only the steps of the pause lists set it.
//
// PUT and DELETE /e2e/pauses/claude-code/subscription give and take away a pause of claude-code for the subscription
// error. The Lead role uses claude-code, so the pause shows on each page. Only the step of the subscription pause sets it.
//
// The table of the pauses also has a row of dsh. Only the Implementer settings of the Workstream plants/garden#20 and
// of its tasks #21 and #22 use dsh.
//
// The Workstream owner/shop#14 has Autopilot on and one task in ready_for_review.
//
// The Workstream "Hourly backup of the Mobius database" of owner/shop has no number, because the fake GitHub gives a 500 to
// each create of its issue.
//
// The chat tests use the issues owner/shop#7 and #8 with no Workstream, the Workstreams plants/garden#14 to #17 with
// unread Lead messages, the empty chats of plants/garden#18 and #19, the events in the chat of plants/garden#25, the
// Workstreams plants/garden#20 and #30 with tasks that need a human, the user code "user-code" of the second App, the
// user code "shop-code" of the first App, and
// the Workstreams plants/garden#50 and #55 with one closed task and one open task. GitHub does not close #55. The
// Workstream plants/garden#19 has an open task, an open task that the first blocks, a task that needs a human, and an open task #90 whose Start waits for the triage.
// The Workstream owner/shop#12 has two closed tasks and a task with a question of the Lead. It also has four Implementer sessions with the queue reasons of a
// check that runs, a check that waits for a slot, a pause, and a full Role. The session with the pause belongs to the
// working task #45, so the Tasks board, the task list and the Agents page show the same pause.
// The Workstream plants/garden#11 has the task #85. Its Implementer round ran after the engine clock was set, and the
// engine keeps its Harness session until 10:30 UTC. Its number is the lowest of the Workstreams of plants, so the side
// bar lists it last, below the first screen of each screenshot. Only the kept-session tests open it.
// The Workstream plants/garden#60 has a Lead chat of 50 messages, and the Owner saw the first 15. POST
// /e2e/seed-notes/{count} adds count Lead messages to that chat, with no event.
// POST /e2e/changelog-turn adds a Changelog message and a tell_owner message to the Coordinator chat of plants, and DELETE
// /e2e/changelog-turn removes them.
// POST /e2e/approvals/times/fix gives the fixed time to each chat message, Inbox item and action that has a real time.
// PUT /e2e/actions/{id}/state sets the state and the message of a pending action from the queries state and message.
// POST /e2e/inbox-items adds an Inbox item for owner/shop#40 and gives its id. With the query kind, repository,
// workstream, issue, title, reason, text and pullRequest, it adds that item instead, and for kind=todo adds its
// deployment_todos row. DELETE /e2e/inbox-items/{id} removes it. An answer to that item adds a comment to the issue
// and changes nothing else. GET /e2e/open-question gives the ID of the newest open question of the Coordinator. POST and DELETE
// /e2e/repositories/{owner}/{name} add and remove a repository of the fake GitHub. PUT
// /e2e/agents/{issue}/queue-reason sets the queue reason of the live agent of an issue, with no event. DELETE
// /e2e/dispatches/{owner}/{name}/{issue} waits for the dispatch of an issue, removes its task and its
// Lead events, and takes mobius:working off the issue. The query label, if present, is added to the issue.
// DELETE /e2e/ready/plants/garden/{issue} clears the waiting Start (and any mobius:ready label) of an issue of the Workstream plants/garden#19 and waits
// until the task list shows the issue as open.
// DELETE /e2e/records removes the Record messages of the chat of the query repository and workstream that have the query
// text.
// PUT and DELETE /e2e/workstreams/owner/shop/12/implementer set the Implementer setting of that Workstream to
// claude-code, sonnet and low, and clear it, with no record in the chat.
func TestServer(t *testing.T) {
	addr := os.Getenv("MOBIUS_E2E_ADDR")
	if addr == "" {
		t.Skip("MOBIUS_E2E_ADDR is not set. The Playwright tests set it.")
	}
	ctx, stop := signal.NotifyContext(t.Context(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	github := testkit.NewFakeGitHub(t)
	github.FailIssueCreatesOf(waitingTitle)
	github.AddAccount("owner", "User")
	github.AddAccount("plants", "Organization")
	github.InstallSecondApp("plants")
	for _, workstream := range []struct {
		repository string
		number     int64
		title      string
	}{
		{"owner/shop", 12, "Integrate loyalty plans"},
		{"owner/shop", 13, "Seasonal prices"},
		{"owner/shop", 14, "Early renewals"},
		{"plants/garden", 11, "Sow the herbs"},
		{"plants/garden", 12, "Plant roses"},
		{"plants/garden", 14, "Water the roses"},
		{"plants/garden", 15, "Feed the roses"},
		{"plants/garden", 16, "Cut the roses"},
		{"plants/garden", 17, "Sell the roses"},
		{"plants/garden", 18, "Prune the roses"},
		{"plants/garden", 19, "Mulch the beds"},
		{"plants/garden", 20, "Plant tulips"},
		{"plants/garden", 25, "Read the comments"},
		{"plants/garden", 30, "Plant lilies"},
		{"plants/garden", 50, "Plant daisies"},
		{"plants/garden", 55, "Plant asters"},
		{"plants/garden", 60, "Sort the seeds"},
	} {
		github.AddIssue(workstream.repository, workstream.number, workstream.title)
		github.AddLabel(workstream.repository, workstream.number, "mobius:workstream", "owner")
	}
	github.AddLabel("owner/shop", 14, "mobius:maintenance", "owner")
	github.SetBody("owner/shop", 14, "**Goal**\nLet customers renew a plan one month early.\n\n**Scope**\n- Add a button to the renewal page.\n- Send a mail after the renewal.\n\n**Limits**\n- Do not change the price of a plan.")
	github.AddSubIssueOf("owner/shop", 12, 41, "Add plan model")
	github.AddSubIssueOf("owner/shop", 12, 42, "Let customers change plans")
	github.AddSubIssueOf("owner/shop", 12, 30, "Name the plan tiers")
	github.AddLabel("owner/shop", 30, "mobius:question", "owner")
	github.AddSubIssueOf("owner/shop", 13, 43, "Add season table")
	github.CloseIssue("owner/shop", 43)
	github.OpenPullRequest("owner/shop", "Add plan model", "mobius/41")
	github.AddSubIssueOf("owner/shop", 12, 45, "Pick the plan limits")
	github.AddSubIssueOf("plants/garden", 11, 85, "Water the new beds")
	github.SetBody("owner/shop", 45, "Each plan has a limit of seats.")
	github.AddSubIssueOf("owner/shop", 41, 36, "Rename the plan table")
	github.AddSubIssueOf("owner/shop", 12, 37, "Remove the old plan page")
	github.CloseIssue("owner/shop", 36)
	github.CloseIssue("owner/shop", 37)
	github.AddSubIssueOf("owner/shop", 12, 21, "Plan limits")
	github.AddLabel("owner/shop", 21, "mobius:project", "owner")
	github.AddSubIssueOf("owner/shop", 21, 22, "Show the plan limit in the account menu")
	github.AddSubIssueOf("owner/shop", 21, 23, "Add the plan limit to the settings page")
	github.AddSubIssueOf("owner/shop", 21, 24, "Name the plan limit")
	github.CloseIssue("owner/shop", 24)
	github.AddSubIssueOf("owner/shop", 12, 25, "Maintenance")
	github.AddLabel("owner/shop", 25, "mobius:project", "owner")
	github.AddLabel("owner/shop", 25, "mobius:evergreen", "owner")
	github.SetBody("owner/shop", 12, "Reward repeat customers.\n\n- Points on every order\n- One **free** plan for staff")
	github.SetBody("owner/shop", 13, "Change the prices for each season.")
	github.SetBody("plants/garden", 18, "Cut the **old** canes in March.")
	github.SetBody("plants/garden", 19, "Put **bark** on the beds.\n\n**Goal**\nKeep the soil of each bed wet in the summer.\n\n**Scope**\n- Put a layer of bark, 5 cm high, on each bed.\n- Buy the bark in bags of 50 litres.\n- Keep the bark away from the stems of the roses.\n\n**Limits**\n- Do not put bark on the paths.\n- Do not buy bark that has been treated with paint.\n\n**Done**\n- Each bed has a layer of bark.\n- The roses have no bark at their stems.")
	github.SetBody("plants/garden", 60, "Sort the **seeds** by month.")
	github.AddIssue("owner/shop", 40, "Renew a month early")
	github.AddIssue("owner/shop", 35, "Hold the plan renewals")
	github.AddLabel("owner/shop", 35, "mobius:working", testkit.AppSlug+"[bot]")
	github.AddLabel("owner/shop", 41, "mobius:needs-human", "owner")
	github.AddLabel("owner/shop", 42, "mobius:needs-human", "owner")
	github.AddSubIssueOf("owner/shop", 12, 38, "Show the plan prices")
	github.AddSubIssueOf("owner/shop", 12, 39, "Send the plan receipts")
	github.AddIssue("owner/shop", 7, "Add plan prices")
	github.AddIssue("owner/shop", 8, "Add plan names")
	github.AddSubIssueOf("plants/garden", 20, 21, "Dig the tulip beds")
	github.AddSubIssueOf("plants/garden", 20, 22, "Buy tulip bulbs")
	github.AddSubIssueOf("plants/garden", 30, 31, "Dig the lily beds along the north fence and along the south fence")
	github.AddSubIssueOf("plants/garden", 30, 32, "Buy lily bulbs")
	for _, number := range []int64{21, 22, 31, 32} {
		github.AddLabel("plants/garden", number, "mobius:needs-human", "owner")
	}
	github.AddUserCode(testkit.SecondAppID, "user-code", "owner")
	github.AddUserCode(testkit.AppID, "shop-code", "owner")
	github.AddSubIssueOf("plants/garden", 50, 51, "Buy daisy seeds")
	github.CloseIssue("plants/garden", 51)
	github.AddSubIssueOf("plants/garden", 50, 52, "Sow the daisies")
	github.AddSubIssueOf("plants/garden", 50, 53, "Cost reports")
	github.AddLabel("plants/garden", 53, "mobius:project", "owner")
	// An open Project is an open task of #50, so the note "All tasks are closed." would not show.
	github.CloseIssue("plants/garden", 53)
	github.AddSubIssueOf("plants/garden", 55, 56, "Buy aster seeds")
	github.CloseIssue("plants/garden", 56)
	github.AddSubIssueOf("plants/garden", 55, 57, "Sow the asters")
	github.FailClose("plants/garden", 55)
	github.AddSubIssueOf("plants/garden", 19, 70, "Order the bark")
	github.AddSubIssueOf("plants/garden", 19, 71, "Spread the bark")
	github.AddBlockedBy("plants/garden", 71, 70)
	github.AddSubIssueOf("plants/garden", 19, 72, "Water the bark")
	github.AddLabel("plants/garden", 72, "mobius:needs-human", "owner")
	github.AddSubIssueOf("plants/garden", 19, 90, "Choose the bark color")
	engine.Release = "v0.1.0"
	github.SetLatestRelease("v0.1.4")
	github.SetComparedCommits(
		"Send all events and Owner messages to one Lead session (#317)",
		"Check for a new release each hour (#316)\n\nThe check runs once each hour.",
		"Keep a Workstream in the list when its sub-issues cannot be read (#314)",
		"Show the release changes in a modal before the upgrade (#320)",
	)
	_, portText, err := net.SplitHostPort(addr)
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.ParseUint(portText, 10, 16)
	if err != nil {
		t.Fatal(err)
	}
	// The Checkup page shows the path of each tool, so the data directory has the same path for the same port.
	// CI always uses port 6464. A run on a free port cannot use the directory of another run.
	dataDir := fmt.Sprintf("/tmp/mobius-e2e-%d", port)
	if err := os.RemoveAll(dataDir); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dataDir) })
	testkit.InstallFakeAgent(t, dataDir, script)
	fixTools(t, dataDir)
	cfg := testserver.Config(t, dataDir)
	cfg.Organizations = map[string]config.Organization{"plants": {IssueRepository: "plants/garden"}}
	server := testserver.StartWith(t, cfg, github.URL)
	testserver.StartBun(t, server, cfg, github.URL)
	// The Owner dismissed the items of the missing Workstreams, so the Inbox shows only the fixture items.
	if _, err := server.DB.Exec(`INSERT INTO missing_workstream_dismissals (organization, kind)
		VALUES ('plants', 'missing maintenance'), ('plants', 'missing skills')`); err != nil {
		t.Fatal(err)
	}
	dist, err := fs.Sub(web.Dist, "dist")
	if err != nil {
		t.Fatal(err)
	}
	server.Mux.Handle("/", web.Handler(dist))
	server.Mux.HandleFunc("POST /e2e/repositories/{owner}/{name}", func(_ http.ResponseWriter, r *http.Request) {
		github.AddRepository(r.PathValue("owner") + "/" + r.PathValue("name"))
	})
	server.Mux.HandleFunc("DELETE /e2e/repositories/{owner}/{name}", func(_ http.ResponseWriter, r *http.Request) {
		github.RemoveRepository(r.PathValue("owner") + "/" + r.PathValue("name"))
	})
	var lastStepTime, lastTaskState atomic.Int64
	server.Mux.HandleFunc("POST /e2e/times/fix", func(w http.ResponseWriter, _ *http.Request) {
		for query, last := range map[string]int64{
			"UPDATE step_times SET started_at = ?1, ended_at = ?1 WHERE id > ?2":  lastStepTime.Load(),
			"UPDATE task_states SET started_at = ?1, ended_at = ?1 WHERE id > ?2": lastTaskState.Load(),
		} {
			if _, err := server.DB.Exec(query, "2026-09-28T09:30:00Z", last); err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
		}
	})
	server.Mux.HandleFunc("POST /e2e/approvals/times/fix", func(w http.ResponseWriter, _ *http.Request) {
		for _, query := range []string{
			"UPDATE chat_messages SET time = ?1, delivered_at = iif(delivered_at IS NULL, NULL, ?1), stopped_at = iif(stopped_at IS NULL, NULL, ?1), cancelled_at = iif(cancelled_at IS NULL, NULL, ?1) WHERE time > ?1",
			"UPDATE inbox_items SET time = ?1 WHERE time > ?1",
			"UPDATE pending_actions SET time = ?1, decided_at = iif(decided_at IS NULL, NULL, ?1) WHERE time > ?1",
		} {
			if _, err := server.DB.Exec(query, "2026-09-28T09:30:00Z"); err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
		}
		// The engine retries a failed message after 5 minutes, so a failure time in the past would start a chat in the test.
		if _, err := server.DB.Exec("UPDATE chat_messages SET failed_at = '2100-09-28T09:30:00Z' WHERE failed_at IS NOT NULL"); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
	})
	server.Mux.HandleFunc("PUT /e2e/actions/{id}/state", func(w http.ResponseWriter, r *http.Request) {
		query := r.URL.Query()
		if _, err := server.DB.Exec("UPDATE pending_actions SET state = ?, message = ? WHERE id = ?", query.Get("state"), query.Get("message"), r.PathValue("id")); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
		}
	})
	server.Mux.HandleFunc("POST /e2e/inbox-items", func(w http.ResponseWriter, r *http.Request) {
		query := r.URL.Query()
		params := store.AddInboxItemParams{
			Kind:                 "Lead failed",
			Organization:         "owner",
			Repository:           "owner/shop",
			WorkstreamRepository: "owner/shop",
			Workstream:           12,
			Issue:                40,
			Title:                `Lead of #12 Integrate loyalty plans did not get: "Start the work on the plan tiers."`,
			Reason:               "The Lead did not get your message",
			Time:                 "2026-09-28T09:30:00Z",
		}
		if kind := query.Get("kind"); kind != "" {
			params.Kind = kind
			params.Organization, _, _ = strings.Cut(query.Get("repository"), "/")
			params.Repository = query.Get("repository")
			params.WorkstreamRepository = params.Repository
			params.Workstream, _ = strconv.ParseInt(query.Get("workstream"), 10, 64)
			params.Issue, _ = strconv.ParseInt(query.Get("issue"), 10, 64)
			params.Title = query.Get("title")
			params.Reason = query.Get("reason")
			params.Text = query.Get("text")
			params.PullRequest, _ = strconv.ParseInt(query.Get("pullRequest"), 10, 64)
			params.Link = fmt.Sprintf("https://github.com/%s/issues/%d", params.Repository, params.Issue)
		}
		queries := store.New(server.DB)
		item, err := queries.AddInboxItem(r.Context(), params)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		if params.Kind == "todo" {
			err := queries.AddDeploymentTodo(r.Context(), store.AddDeploymentTodoParams{
				Task:      0,
				InboxItem: item.ID,
				Kind:      "env_var",
				Name:      params.Title,
				Path:      "internal/config/config.go",
				Line:      42,
				Reason:    "The server reads it at the start and has no default.",
				Mandatory: 1,
			})
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
		}
		if params.Kind == "question" && params.Repository != "" && params.Issue != 0 {
			github.AddLabel(params.Repository, params.Issue, "mobius:question", "owner")
		}
		_, _ = fmt.Fprint(w, item.ID)
	})
	server.Mux.HandleFunc("GET /e2e/open-question", func(w http.ResponseWriter, _ *http.Request) {
		var id int64
		if err := server.DB.QueryRow("SELECT id FROM inbox_items WHERE kind = 'question' AND repository = '' AND dismissed_at IS NULL ORDER BY id DESC LIMIT 1").Scan(&id); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		_, _ = fmt.Fprint(w, id)
	})
	server.Mux.HandleFunc("DELETE /e2e/inbox-items/{id}", func(w http.ResponseWriter, r *http.Request) {
		var kind, repository string
		var issue int64
		_ = server.DB.QueryRow("SELECT kind, repository, issue FROM inbox_items WHERE id = ?", r.PathValue("id")).Scan(&kind, &repository, &issue)
		if _, err := server.DB.Exec("DELETE FROM deployment_todos WHERE inbox_item = ?", r.PathValue("id")); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		if _, err := server.DB.Exec("DELETE FROM inbox_items WHERE id = ?", r.PathValue("id")); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		if kind == "question" && repository != "" && issue != 0 && slices.Contains(github.Labels(repository, issue), "mobius:question") {
			github.RemoveLabel(repository, issue, "mobius:question", "owner")
		}
	})
	server.Mux.HandleFunc("DELETE /e2e/records", func(w http.ResponseWriter, r *http.Request) {
		query := r.URL.Query()
		if _, err := server.DB.Exec("DELETE FROM chat_messages WHERE author = 'Record' AND repository = ? AND workstream = ? AND text = ?", query.Get("repository"), query.Get("workstream"), query.Get("text")); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
		}
	})
	server.Mux.HandleFunc("PUT /e2e/workstreams/owner/shop/12/implementer", func(w http.ResponseWriter, r *http.Request) {
		if err := server.Engine.SetIssueBinding(r.Context(), "implementer", "owner/shop", 12, config.ClaudeCode, "sonnet", "low"); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
		}
	})
	server.Mux.HandleFunc("DELETE /e2e/workstreams/owner/shop/12/implementer", func(w http.ResponseWriter, r *http.Request) {
		if err := server.Engine.ClearIssueBinding(r.Context(), "implementer", "owner/shop", 12); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
		}
	})
	server.Mux.HandleFunc("PUT /e2e/tasks/owner/shop/30/antigravity", func(w http.ResponseWriter, _ *http.Request) {
		if _, err := server.DB.Exec(`INSERT OR REPLACE INTO issue_bindings (repository, issue, role, harness, model, effort, updated_at)
			VALUES ('owner/shop', 30, 'implementer', 'antigravity', 'antigravity-model', '', '2026-09-28T09:30:00Z')`); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
		}
	})
	server.Mux.HandleFunc("DELETE /e2e/tasks/owner/shop/30/antigravity", func(w http.ResponseWriter, _ *http.Request) {
		if _, err := server.DB.Exec("DELETE FROM issue_bindings WHERE repository = 'owner/shop' AND issue = 30 AND role = 'implementer'"); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
		}
	})
	server.Mux.HandleFunc("PUT /e2e/pauses/claude-code/subscription", func(w http.ResponseWriter, _ *http.Request) {
		if _, err := server.DB.Exec(`INSERT OR REPLACE INTO harness_pauses (harness, paused_until, reason) VALUES ('claude-code', '2026-09-28T12:30:00Z', 'subscription')`); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
		}
	})
	server.Mux.HandleFunc("DELETE /e2e/pauses/claude-code/subscription", func(w http.ResponseWriter, _ *http.Request) {
		if _, err := server.DB.Exec("DELETE FROM harness_pauses WHERE harness = 'claude-code'"); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
		}
	})
	server.Mux.HandleFunc("PUT /e2e/agents/{issue}/queue-reason", func(w http.ResponseWriter, r *http.Request) {
		query := r.URL.Query()
		_, err := server.DB.Exec("UPDATE sessions SET queue_reason = ?, queue_wait = nullif(?, '') WHERE issue = ? AND ended_at IS NULL", query.Get("reason"), query.Get("wait"), r.PathValue("issue"))
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
		}
	})

	server.Mux.HandleFunc("POST /e2e/held-work/{kind}/{issue}", func(w http.ResponseWriter, r *http.Request) {
		_, err := server.DB.Exec("INSERT OR REPLACE INTO held_work (kind, repository, issue, held_at) VALUES (?, 'owner/shop', ?, '2026-09-28T09:00:00Z')",
			r.PathValue("kind"), r.PathValue("issue"))
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
		}
	})

	server.Mux.HandleFunc("POST /e2e/recurring-tasks/{owner}/{name}/{number}", func(w http.ResponseWriter, r *http.Request) {
		number, err := strconv.ParseInt(r.PathValue("number"), 10, 64)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		query := r.URL.Query()
		task, err := server.Engine.AddRecurringTask(r.Context(), r.PathValue("owner")+"/"+r.PathValue("name"), number, query.Get("cron"), query.Get("text"), 0)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		if _, err := fmt.Fprint(w, task.ID); err != nil {
			t.Error(err)
		}
	})
	server.Mux.HandleFunc("DELETE /e2e/dispatches/{owner}/{name}/{issue}", func(w http.ResponseWriter, r *http.Request) {
		repository := r.PathValue("owner") + "/" + r.PathValue("name")
		issue, err := strconv.ParseInt(r.PathValue("issue"), 10, 64)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		// The dispatch writes its Lead event last.
		for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(10 * time.Millisecond) {
			var events int
			if err := server.DB.QueryRow("SELECT COUNT(*) FROM lead_events WHERE repository = ? AND issue = ?", repository, issue).Scan(&events); err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			if events > 0 {
				break
			}
			if time.Now().After(deadline) {
				http.Error(w, "no dispatch", http.StatusNotFound)
				return
			}
		}
		for _, query := range []string{
			"DELETE FROM chat_messages WHERE id IN (SELECT chat_message FROM lead_events WHERE repository = ?1 AND issue = ?2)",
			"DELETE FROM lead_events WHERE repository = ?1 AND issue = ?2",
			"DELETE FROM tasks WHERE repository = ?1 AND issue = ?2",
		} {
			if _, err := server.DB.Exec(query, repository, issue); err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
		}
		github.RemoveLabel(repository, issue, "mobius:working", "owner")
		if label := r.URL.Query().Get("label"); label != "" {
			github.AddLabel(repository, issue, label, "owner")
		}
	})

	server.Mux.HandleFunc("DELETE /e2e/ready/plants/garden/{issue}", func(w http.ResponseWriter, r *http.Request) {
		issue, err := strconv.ParseInt(r.PathValue("issue"), 10, 64)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if slices.Contains(github.Labels("plants/garden", issue), "mobius:ready") {
			github.RemoveLabel("plants/garden", issue, "mobius:ready", "owner")
		}
		if _, err := server.DB.Exec("UPDATE issues SET start_requested_at = NULL, start_requested_by = '' WHERE repository = 'plants/garden' AND number = ?", issue); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(10 * time.Millisecond) {
			lines, err := server.Engine.Tasks(r.Context(), "plants/garden", 19)
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			if slices.ContainsFunc(lines, func(line engine.TaskLine) bool { return line.Number == issue && line.State == "open" }) {
				return
			}
			if time.Now().After(deadline) {
				http.Error(w, "the task list does not show the issue as open", http.StatusGatewayTimeout)
				return
			}
		}
	})

	waitForWorkstream := func(w http.ResponseWriter, repository string, number int64, open bool) {
		for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(10 * time.Millisecond) {
			var count int
			if err := server.DB.QueryRow("SELECT COUNT(*) FROM workstreams WHERE repository = ? AND number = ? AND state = 'open'", repository, number).Scan(&count); err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			if (count == 1) == open {
				return
			}
			if time.Now().After(deadline) {
				http.Error(w, "the copy does not have the expected Workstream state", http.StatusGatewayTimeout)
				return
			}
		}
	}
	server.Mux.HandleFunc("PUT /e2e/workstreams/owner/shop/{number}", func(w http.ResponseWriter, r *http.Request) {
		number, err := strconv.ParseInt(r.PathValue("number"), 10, 64)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		github.AddIssue("owner/shop", number, r.URL.Query().Get("title"))
		github.AddLabel("owner/shop", number, "mobius:workstream", "owner")
		waitForWorkstream(w, "owner/shop", number, true)
	})
	server.Mux.HandleFunc("DELETE /e2e/workstreams/owner/shop/{number}", func(w http.ResponseWriter, r *http.Request) {
		number, err := strconv.ParseInt(r.PathValue("number"), 10, 64)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		github.CloseIssue("owner/shop", number)
		waitForWorkstream(w, "owner/shop", number, false)
	})

	var ready atomic.Bool
	server.Mux.HandleFunc("GET /e2e/ready", func(w http.ResponseWriter, _ *http.Request) {
		if !ready.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
	})

	listener, err := net.Listen("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: server.Mux, ReadHeaderTimeout: 10 * time.Second}
	go func() { _ = srv.Serve(listener) }()

	if os.Getenv("MOBIUS_E2E_APPS") == "1" {
		for _, app := range []store.AddGitHubAppParams{
			{AppID: testkit.AppID, Slug: testkit.AppSlug, ClientID: testkit.AppClientID, ClientSecret: testkit.AppClientSecret},
			{AppID: testkit.SecondAppID, Slug: testkit.SecondAppSlug, ClientID: testkit.SecondAppClientID, ClientSecret: testkit.SecondAppClientSecret},
		} {
			app.PrivateKey = testkit.AppPrivateKey
			if err := store.New(server.DB).AddGitHubApp(ctx, app); err != nil {
				t.Fatal(err)
			}
		}
	}
	testkit.WaitFor(t, func() bool {
		var apps int
		if err := server.DB.QueryRow("SELECT COUNT(*) FROM github_apps").Scan(&apps); err != nil {
			t.Fatal(err)
		}
		return apps == 2
	})
	github.AddRepository("owner/shop")
	github.AddRepository("plants/garden")
	github.AddRepository("plants/mobius-skills")
	github.PushCommit("owner/shop", "mobius/41", "Add the plan model")

	// The first poll of owner/shop after the Playwright tests create the App creates the
	// Mobius labels. Then, for the Checkup screen, one label is missing again and one label
	// has a wrong color.
	testkit.WaitFor(t, func() bool { return len(github.RepositoryLabels("owner/shop")) == len(engine.Labels) })
	github.DeleteRepositoryLabel("owner/shop", "mobius:skills")
	github.AddRepositoryLabel("owner/shop", "mobius:working", "ededed", "A Mobius agent works on this task")
	server.WaitForFirstPoll(t, "plants/garden")
	testkit.WaitFor(t, func() bool {
		var rows int
		if err := server.DB.QueryRow("SELECT COUNT(*) FROM workstreams WHERE repository = 'owner/shop' AND number = 14").Scan(&rows); err != nil {
			t.Fatal(err)
		}
		return rows == 1
	})
	// The screenshots of #14 show an empty chat, so its level has no Lead event and no chat record.
	if _, err := server.DB.Exec("UPDATE workstreams SET autopilot = 1 WHERE repository = 'owner/shop' AND number = 14"); err != nil {
		t.Fatal(err)
	}
	github.AddLabel("owner/shop", 14, "mobius:autopilot", "owner")

	shop := engine.ChatKey{Organization: "owner", Repository: "owner/shop", Workstream: 12}
	github.AddLabel("owner/shop", 45, "mobius:ready", "owner")
	github.AddLabel("plants/garden", 90, "mobius:ready", "owner")
	github.AddLabel("plants/garden", 90, "mobius:triage", "owner")
	testkit.WaitFor(t, func() bool {
		var waiting int
		if err := server.DB.QueryRow("SELECT COUNT(*) FROM issues WHERE repository = 'plants/garden' AND number = 90 AND triage AND start_requested_at IS NOT NULL").Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		return waiting == 1
	})
	// The fixture chats show no Record of these two Starts. A Record of a later Start stays.
	testkit.WaitFor(t, func() bool {
		var records int
		if err := server.DB.QueryRow("SELECT COUNT(*) FROM chat_messages WHERE author = 'Record' AND text LIKE '@owner started %'").Scan(&records); err != nil {
			t.Fatal(err)
		}
		return records == 2
	})
	if _, err := server.DB.Exec("DELETE FROM chat_messages WHERE author = 'Record' AND text LIKE '@owner started %'"); err != nil {
		t.Fatal(err)
	}
	waitForChat(t, server, shop, "tell_owner")
	testkit.WaitFor(t, func() bool {
		var open int
		if err := server.DB.QueryRow("SELECT COUNT(*) FROM inbox_items WHERE kind = 'question'").Scan(&open); err != nil {
			t.Fatal(err)
		}
		return open == 1
	})
	chat(ctx, t, server, shop, question, "Lead")
	chat(ctx, t, server, engine.ChatKey{Organization: "plants", Repository: "plants/garden", Workstream: 12}, "Which roses sell best?", "Lead")
	coordinator := engine.ChatKey{Organization: "owner"}
	chat(ctx, t, server, coordinator, "Start a Workstream for gift cards.", "Coordinator")
	addWaitingWorkstream(ctx, t, server, coordinator)
	// The Lead chat and the Coordinator chat of plants keep their unread replies for the organization switch and for the
	// unread count of the Chat tab.
	chat(ctx, t, server, engine.ChatKey{Organization: "plants"}, "Start a Workstream for gift cards.", "Coordinator")
	for _, key := range []engine.ChatKey{shop, coordinator} {
		view, err := server.Engine.ChatView(ctx, key, 0)
		if err != nil {
			t.Fatal(err)
		}
		if err := server.Engine.SeeChat(ctx, key, view.Messages[len(view.Messages)-1].ID); err != nil {
			t.Fatal(err)
		}
	}
	queries := store.New(server.DB)
	// The engine adds a record for each action of the Owner, and never counts it as unread.
	for _, record := range []struct {
		key  engine.ChatKey
		text string
	}{
		{engine.ChatKey{Organization: "plants", Repository: "plants/garden", Workstream: 12}, "You started #1127."},
		{engine.ChatKey{Organization: "plants", Repository: "plants/garden", Workstream: 12}, "You set the Autopilot level to Start tasks."},
		{engine.ChatKey{Organization: "plants"}, `You dismissed "Which unit?".`},
	} {
		_, err := queries.AddChatMessage(ctx, store.AddChatMessageParams{
			Organization: record.key.Organization,
			Repository:   record.key.Repository,
			Workstream:   record.key.Workstream,
			Author:       "Record",
			InboxItems:   "[]",
			Selections:   "[]",
			Links:        "[]",
			Time:         time.Now().UTC().Format(time.RFC3339Nano),
			Text:         record.text,
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	// The chats of plants/garden#14 to #17 have 12 Lead messages each, and the Owner saw the first 5.
	for number := int64(14); number <= 17; number++ {
		key := engine.ChatKey{Organization: "plants", Repository: "plants/garden", Workstream: number}
		var seen int64
		for n := 1; n <= 12; n++ {
			message, err := queries.AddChatMessage(ctx, store.AddChatMessageParams{
				Organization: key.Organization,
				Repository:   key.Repository,
				Workstream:   key.Workstream,
				Author:       "Lead",
				InboxItems:   "[]",
				Selections:   "[]",
				Links:        "[]",
				Time:         time.Now().UTC().Format(time.RFC3339Nano),
				Text:         fmt.Sprintf("Note %d of #%d. %s", n, number, strings.Repeat("word ", 100)),
			})
			if err != nil {
				t.Fatal(err)
			}
			if n == 5 {
				seen = message.ID
			}
		}
		if err := server.Engine.SeeChat(ctx, key, seen); err != nil {
			t.Fatal(err)
		}
	}
	// One Owner message that the agent did not get, and one that the Owner sent again with a copy after it.
	for _, fixture := range []struct {
		key    engine.ChatKey
		text   string
		failed bool
	}{
		{engine.ChatKey{Organization: "plants", Repository: "plants/garden", Workstream: 14}, "It shows this crossed O icon. Should be a tick.", true},
		{engine.ChatKey{Organization: "plants", Repository: "plants/garden", Workstream: 15}, "Plan the tiers for the shop.", false},
	} {
		fixtureTime := time.Now().UTC().Format(time.RFC3339Nano)
		message, err := queries.AddChatMessage(ctx, store.AddChatMessageParams{
			Organization: fixture.key.Organization,
			Repository:   fixture.key.Repository,
			Workstream:   fixture.key.Workstream,
			Author:       "Owner",
			InboxItems:   "[]",
			Selections:   "[]",
			Links:        "[]",
			Time:         fixtureTime,
			Text:         fixture.text,
		})
		if err != nil {
			t.Fatal(err)
		}
		if fixture.failed {
			if _, err := queries.FailChatMessage(ctx, store.FailChatMessageParams{
				FailedAt: sql.NullString{String: fixtureTime, Valid: true},
				ID:       message.ID,
			}); err != nil {
				t.Fatal(err)
			}
			continue
		}
		if _, err := queries.CancelChatMessage(ctx, store.CancelChatMessageParams{
			CancelledAt: sql.NullString{String: fixtureTime, Valid: true},
			ID:          message.ID,
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := queries.AddChatMessage(ctx, store.AddChatMessageParams{
			Organization: fixture.key.Organization,
			Repository:   fixture.key.Repository,
			Workstream:   fixture.key.Workstream,
			Author:       "Owner",
			InboxItems:   "[]",
			Selections:   "[]",
			Links:        "[]",
			Time:         fixtureTime,
			Text:         fixture.text,
		}); err != nil {
			t.Fatal(err)
		}
	}
	seeds := engine.ChatKey{Organization: "plants", Repository: "plants/garden", Workstream: 60}
	addSeedNote := func(text string) store.ChatMessage {
		message, err := queries.AddChatMessage(ctx, store.AddChatMessageParams{
			Organization: seeds.Organization,
			Repository:   seeds.Repository,
			Workstream:   seeds.Workstream,
			Author:       "Lead",
			InboxItems:   "[]",
			Selections:   "[]",
			Links:        "[]",
			Time:         time.Now().UTC().Format(time.RFC3339Nano),
			Text:         text + " " + strings.Repeat("word ", 100),
		})
		if err != nil {
			t.Fatal(err)
		}
		return message
	}
	var seen int64
	for n := 1; n <= 50; n++ {
		message := addSeedNote(fmt.Sprintf("Seed note %d.", n))
		if n == 15 {
			seen = message.ID
		}
	}
	if err := server.Engine.SeeChat(ctx, seeds, seen); err != nil {
		t.Fatal(err)
	}
	handleChangelogTurn(t, server)
	server.Mux.HandleFunc("POST /e2e/seed-notes/{count}", func(w http.ResponseWriter, r *http.Request) {
		count, err := strconv.Atoi(r.PathValue("count"))
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		for n := 1; n <= count; n++ {
			addSeedNote(fmt.Sprintf("Late note %d.", n))
		}
	})
	// The first event has a word that is wider than a phone.
	for _, text := range []string{
		"A comment arrived: " + strings.Repeat("word", 60) + "\n\nThe rest of the comment.",
		"A label changed.",
	} {
		_, err := queries.AddChatMessage(ctx, store.AddChatMessageParams{
			Organization: "plants",
			Repository:   "plants/garden",
			Workstream:   25,
			Author:       "Event",
			InboxItems:   "[]",
			Selections:   "[]",
			Links:        "[]",
			Time:         time.Now().UTC().Format(time.RFC3339Nano),
			Text:         text,
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	for _, message := range []struct {
		text       string
		inboxItems string
		colors     []color.RGBA
	}{
		{"This is the new plan page.", `[{"reference":"PR #44","title":"Integrate loyalty plans","reason":"PR #44 is ready to merge","link":"https://github.com/plants/garden/pull/44"}]`, []color.RGBA{{37, 99, 235, 255}, {22, 163, 74, 255}}},
		{"", "[]", []color.RGBA{{220, 38, 38, 255}}},
	} {
		added, err := queries.AddChatMessage(ctx, store.AddChatMessageParams{
			Organization: "plants",
			Repository:   "plants/garden",
			Workstream:   25,
			Author:       "Owner",
			InboxItems:   message.inboxItems,
			Selections:   "[]",
			Links:        "[]",
			Time:         time.Now().UTC().Format(time.RFC3339Nano),
			Text:         message.text,
		})
		if err != nil {
			t.Fatal(err)
		}
		dir := filepath.Join(dataDir, "images", fmt.Sprint(added.ID))
		if err := os.MkdirAll(dir, 0o750); err != nil {
			t.Fatal(err)
		}
		for position, fill := range message.colors {
			picture := image.NewRGBA(image.Rect(0, 0, 200, 150))
			for y := range 150 {
				for x := range 200 {
					picture.SetRGBA(x, y, fill)
				}
			}
			var data bytes.Buffer
			if err := png.Encode(&data, picture); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, fmt.Sprintf("%d.png", position)), data.Bytes(), 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}

	spec := implementerSpec(t, server, 41)
	if err := server.DB.QueryRow("SELECT MIN(id) FROM sessions WHERE role = ?", engine.LeadRole).Scan(&spec.Parent); err != nil {
		t.Fatal(err)
	}
	if _, err := server.DB.Exec("UPDATE tasks SET pull_request = 44 WHERE id = ?", spec.Task); err != nil {
		t.Fatal(err)
	}
	implementer, err := server.Engine.Start(ctx, spec)
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = implementer.Prompt(ctx, "Store the plan prices in cents.", nil) }()
	setNeedsHuman(t, server, github, spec.Task)
	lead := engine.Spec{Role: engine.LeadRole, Organization: "owner", Repository: "owner/shop", Workstream: 12, Dir: t.TempDir()}
	if _, err := server.Engine.Start(ctx, lead); err != nil {
		t.Fatal(err)
	}
	testkit.WaitFor(t, func() bool {
		var lines int
		if err := server.DB.QueryRow("SELECT COUNT(*) FROM transcript WHERE json LIKE '%The plan prices are in cents now.%'").Scan(&lines); err != nil {
			t.Fatal(err)
		}
		return lines == 1
	})
	testkit.WaitFor(t, func() bool {
		found, err := server.Engine.NeedsHuman(ctx)
		if err != nil {
			t.Fatal(err)
		}
		return slices.ContainsFunc(found, func(issue engine.NeedsHuman) bool {
			return issue.Number == 41 && issue.Stopped && issue.PullRequest == 44
		}) && slices.Contains(github.Labels("owner/shop", 41), "mobius:needs-human")
	})
	server.Engine.SetClock(func() time.Time { return time.Date(2026, 9, 28, 9, 30, 0, 0, time.UTC) })
	keepImplementer(t, server, github, "plants/garden", 11, 85)
	addRecurringTasks(ctx, t, server)
	if err := queries.SetHarnessPause(ctx, store.SetHarnessPauseParams{Harness: "antigravity", PausedUntil: "2026-09-28T12:00:00Z"}); err != nil {
		t.Fatal(err)
	}
	for _, stopped := range []struct {
		repository string
		workstream int64
		issue      int64
	}{{"owner/shop", 12, 42}, {"plants/garden", 20, 21}, {"plants/garden", 20, 22}, {"plants/garden", 30, 31}, {"plants/garden", 30, 32}, {"plants/garden", 19, 72}} {
		if _, err := server.DB.Exec(`INSERT INTO tasks (repository, workstream_repository, issue, workstream, state, dispatched_at, state_at)
			VALUES (?1, ?1, ?2, ?3, 'needs_human', ?4, ?4)`, stopped.repository, stopped.issue, stopped.workstream, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
			t.Fatal(err)
		}
	}
	for number, state := range map[int64]string{38: "checks", 39: "approval"} {
		if _, err := server.DB.Exec(`INSERT INTO tasks (repository, workstream_repository, issue, workstream, state, dispatched_at, state_at)
			VALUES ('owner/shop', 'owner/shop', ?1, 12, ?2, ?3, ?3)`, number, state, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
			t.Fatal(err)
		}
		github.AddLabel("owner/shop", number, "mobius:working", testkit.AppSlug+"[bot]")
	}
	if _, err := server.DB.Exec("UPDATE tasks SET state = 'working' WHERE repository = 'owner/shop' AND issue = 45"); err != nil {
		t.Fatal(err)
	}
	if _, err := server.DB.Exec(`INSERT INTO tasks (repository, workstream_repository, issue, workstream, state, dispatched_at, state_at)
		VALUES ('owner/shop', 'owner/shop', 40, 14, 'ready_for_review', ?1, ?1)`, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatal(err)
	}
	if _, err := server.DB.Exec(`INSERT INTO lead_events (repository, workstream, issue_repository, issue, kind, payload, time, delivered_at)
		VALUES ('owner/shop', 12, 'owner/shop', 41, 'stop', '2026-09-28 09:30 UTC stop of #41 "Add plan model": the CI of the head commit failed, and a fix round cannot change it.', '2026-09-28T09:30:00Z', '2026-09-28T09:30:00Z')`); err != nil {
		t.Fatal(err)
	}
	for _, version := range []struct{ author, reason, text string }{
		{"curator", "Add: two Implementer sessions used npm and not pnpm", "Run make fmt before each commit.\nUse pnpm for the frontend.\n"},
		{"curator", "Add: three fix rounds repeated the same wait with a fixed sleep in tests", "Run make fmt before each commit.\nUse pnpm for the frontend.\nWait for a condition with testkit.WaitFor.\n"},
		{"owner", "", "Run make fmt before each commit and each push.\nUse pnpm for the frontend.\nWait for a condition with testkit.WaitFor.\nWrite each message in Simplified Technical English.\n"},
		{"curator", "Add: fix rounds searched the same log files again", "Run make fmt before each commit and each push.\nUse pnpm for the frontend.\nWait for a condition with testkit.WaitFor.\nWrite each message in Simplified Technical English.\nCheck the logs of each failed job before you change a test, and name the test that failed, the line of the log that shows the failure, the cause that you found, and the change that fixes the cause, so the next fix round does not repeat the same search of the log files in the same pull request.\n"},
		{"curator", "Change: the long line names the edit of a test", "Run make fmt before each commit and each push.\nUse pnpm for the frontend.\nWait for a condition with testkit.WaitFor.\nWrite each message in Simplified Technical English.\nCheck the logs of each failed job before you edit a test, and name the test that failed, the line of the log that shows the failure, the cause that you found, and the change that fixes the cause, so the next Implementer does not repeat the same search of the log files in the same pull request.\n"},
	} {
		if err := server.Engine.SaveMemory(ctx, "owner/shop", "shared", version.author, version.reason, version.text); err != nil {
			t.Fatal(err)
		}
	}
	for _, text := range []string{
		"Use pnpm for the frontend.\n",
		"Use pnpm for the frontend.\nRun the tests of a changed package.\n",
	} {
		if err := server.Engine.SaveMemory(ctx, "owner/shop", engine.ImplementerRole, "owner", "", text); err != nil {
			t.Fatal(err)
		}
	}
	for _, session := range []struct {
		number  int64
		harness string
		reason  string
		wait    string
	}{
		{38, "claude-code", "runs .mobius/check", "local_check"},
		{39, "claude-code", "waits for a check slot", "check_slot"},
		{45, "antigravity", "paused until 2026-09-28 12:00 UTC", "paused"},
		{42, "claude-code", "no free Implementer slot (2/2)", "slot"},
	} {
		if _, err := server.DB.Exec(`INSERT INTO sessions (role, harness, model, organization, repository, workstream_repository, workstream, issue, started_at, queue_reason, queue_wait)
			VALUES (?, ?, 'sonnet', 'owner', 'owner/shop', 'owner/shop', 12, ?, ?, ?, ?)`,
			engine.ImplementerRole, session.harness, session.number, time.Now().UTC().Format(time.RFC3339Nano), session.reason, session.wait); err != nil {
			t.Fatal(err)
		}
	}
	testkit.WaitFor(t, func() bool {
		_, _, err := server.Engine.NextBinding(ctx, "implementer", "owner/shop", 38)
		return err == nil
	})
	if err := server.Engine.SetIssueBinding(ctx, "implementer", "owner/shop", 38, config.ClaudeCode, "sonnet", "medium"); err != nil {
		t.Fatal(err)
	}
	pauseDSHForSettings(ctx, t, server)
	fixTimes(t, server, github)
	addTurnUsage(t, server)
	addSkillUses(t, server)
	addStepTimes(t, server)
	addQuality(t, server)
	for query, last := range map[string]*atomic.Int64{
		"SELECT MAX(id) FROM step_times":  &lastStepTime,
		"SELECT MAX(id) FROM task_states": &lastTaskState,
	} {
		var id int64
		if err := server.DB.QueryRow(query).Scan(&id); err != nil {
			t.Fatal(err)
		}
		last.Store(id)
	}
	go func() { _, _ = server.Engine.Drain(ctx) }()
	testkit.WaitFor(t, func() bool { return server.Engine.Draining().On })
	held := implementerSpec(t, server, 35)
	go func() { _, _ = server.Engine.Start(ctx, held) }()
	testkit.WaitFor(t, func() bool {
		result, err := server.DB.Exec("UPDATE sessions SET started_at = ? WHERE queue_wait = 'drain'", "2026-09-28T09:30:00Z")
		if err != nil {
			t.Fatal(err)
		}
		changed, err := result.RowsAffected()
		if err != nil {
			t.Fatal(err)
		}
		return changed > 0
	})
	ready.Store(true)
	<-ctx.Done()
	_ = srv.Close()
}

// pauseDSHForSettings pauses dsh. No Role uses dsh. Only the Implementer settings of plants/garden#20 and of its
// tasks #21 and #22 use it, so its banner shows only in the Workstream plants/garden#20.
func pauseDSHForSettings(ctx context.Context, t *testing.T, server *testserver.Server) {
	t.Helper()
	testkit.WaitFor(t, func() bool {
		for _, task := range []int64{21, 22} {
			if _, _, err := server.Engine.NextBinding(ctx, "implementer", "plants/garden", task); err != nil {
				return false
			}
		}
		return true
	})
	if err := store.New(server.DB).SetHarnessPause(ctx, store.SetHarnessPauseParams{Harness: "dsh", PausedUntil: "2026-09-29T08:30:00Z"}); err != nil {
		t.Fatal(err)
	}
	for _, issue := range []int64{20, 21, 22} {
		if _, err := server.DB.Exec(`INSERT INTO issue_bindings (repository, issue, role, harness, model, effort, updated_at)
			VALUES ('plants/garden', ?, 'implementer', 'dsh', 'dsh-model', '', '2026-09-28T09:30:00Z')`, issue); err != nil {
			t.Fatal(err)
		}
	}
}

// addRecurringTasks gives plants/garden#50 an active recurring task, and a paused recurring task in its Project #53, with fixed times. It runs after
// SetClock, so the next times and the times of the checks do not change. The Workstream plants/garden#55 has no task.
func addRecurringTasks(ctx context.Context, t *testing.T, server *testserver.Server) {
	t.Helper()
	const repository = "plants/garden"
	active, err := server.Engine.AddRecurringTask(ctx, repository, 50, "0 8 * * 1-5", "Check the open pull requests and tell me which ones wait for a review.", 0)
	if err != nil {
		t.Fatal(err)
	}
	paused, err := server.Engine.AddRecurringTask(ctx, repository, 50, "0 9 * * 1", "Weekly cost report", 53)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := server.Engine.SetRecurringTaskPaused(ctx, repository, 50, paused.ID, true); err != nil {
		t.Fatal(err)
	}
	for _, run := range []struct{ time, result, reason string }{
		{"2026-09-24T08:00:00Z", "event", ""},
		{"2026-09-25T08:00:00Z", "skipped", "the earlier event is not delivered yet"},
		{"2026-09-28T08:00:00Z", "event", ""},
		{"2026-09-28T12:00:00Z", "manual", ""},
	} {
		if _, err := server.DB.Exec("INSERT INTO recurring_task_runs (recurring_task, time, result, reason) VALUES (?, ?, ?, ?)",
			active.ID, run.time, run.result, run.reason); err != nil {
			t.Fatal(err)
		}
	}
}

// chat sends the Owner message text to the chat of key, and waits for the reply of author and the end of the session.
func chat(ctx context.Context, t *testing.T, server *testserver.Server, key engine.ChatKey, text, author string) {
	t.Helper()
	if err := server.Engine.SendChat(ctx, key, "", text, nil, nil, nil, false, 0); err != nil {
		t.Fatal(err)
	}
	waitForChat(t, server, key, author)
}

// handleChangelogTurn serves POST and DELETE /e2e/changelog-turn. POST adds the messages that a changelog turn leaves in
// the Coordinator chat of plants: the Changelog message and the tell_owner message. The reply text of that turn is in no
// chat. DELETE removes the two messages. The chat of plants shows them only between the two calls.
func handleChangelogTurn(t *testing.T, server *testserver.Server) {
	t.Helper()
	queries := store.New(server.DB)
	var ids []int64
	server.Mux.HandleFunc("POST /e2e/changelog-turn", func(w http.ResponseWriter, r *http.Request) {
		for _, message := range []struct{ author, text string }{
			{"Changelog", "Changelog from v0.1.3 to v0.1.4\n\n1 pull requests.\n\n- #2000 Show the usage\n"},
			{"tell_owner", "Release v0.1.4 makes the usage flag of the tests unnecessary."},
		} {
			added, err := queries.AddChatMessage(r.Context(), store.AddChatMessageParams{
				Organization: "plants",
				Author:       message.author,
				InboxItems:   "[]",
				Selections:   "[]",
				Links:        "[]",
				Time:         time.Now().UTC().Format(time.RFC3339Nano),
				Text:         message.text,
			})
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			ids = append(ids, added.ID)
		}
	})
	server.Mux.HandleFunc("DELETE /e2e/changelog-turn", func(w http.ResponseWriter, r *http.Request) {
		for _, id := range ids {
			if err := queries.DeleteChatMessage(r.Context(), id); err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
		}
		ids = nil
	})
}

// addWaitingWorkstream makes the Coordinator of owner create the Workstream waitingTitle, and approves the action. The
// send of the create gets a 5xx from the fake GitHub on each poll, so the row keeps no number. The chat of the
// Coordinator keeps none of the messages of this step.
func addWaitingWorkstream(ctx context.Context, t *testing.T, server *testserver.Server, coordinator engine.ChatKey) {
	t.Helper()
	var lastMessage int64
	if err := server.DB.QueryRow("SELECT COALESCE(MAX(id), 0) FROM chat_messages").Scan(&lastMessage); err != nil {
		t.Fatal(err)
	}
	if err := server.Engine.SendChat(ctx, coordinator, "", "Draft the Workstream for the hourly backup.", nil, nil, nil, false, 0); err != nil {
		t.Fatal(err)
	}
	var action int64
	testkit.WaitFor(t, func() bool {
		err := server.DB.QueryRow("SELECT id FROM pending_actions WHERE tool = 'create_workstream' AND state = 'pending'").Scan(&action)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			t.Fatal(err)
		}
		return err == nil
	})
	if _, _, err := server.Engine.ApproveAction(ctx, action, "", engine.Attachments{}); err != nil {
		t.Fatal(err)
	}
	testkit.WaitFor(t, func() bool {
		var undelivered, open int
		if err := server.DB.QueryRow("SELECT COUNT(*) FROM chat_messages WHERE id > ? AND author IN ('Owner', 'Approval') AND display_only = 0 AND delivered_at IS NULL", lastMessage).Scan(&undelivered); err != nil {
			t.Fatal(err)
		}
		if err := server.DB.QueryRow("SELECT COUNT(*) FROM sessions WHERE ended_at IS NULL").Scan(&open); err != nil {
			t.Fatal(err)
		}
		return undelivered == 0 && open == 0
	})
	var rows int
	if err := server.DB.QueryRow("SELECT COUNT(*) FROM workstreams WHERE repository = 'owner/shop' AND number IS NULL AND title = ?", waitingTitle).Scan(&rows); err != nil || rows != 1 {
		t.Fatalf("rows with no number = %d, error = %v", rows, err)
	}
	if _, err := server.DB.Exec("DELETE FROM chat_messages WHERE id > ?", lastMessage); err != nil {
		t.Fatal(err)
	}
}

// waitForChat waits for a message of author in the chat of key, and then for the end of each session.
func waitForChat(t *testing.T, server *testserver.Server, key engine.ChatKey, author string) {
	t.Helper()
	testkit.WaitFor(t, func() bool {
		view, err := server.Engine.ChatView(t.Context(), key, 0)
		if err != nil {
			t.Fatal(err)
		}
		return slices.ContainsFunc(view.Messages, func(message store.ChatMessage) bool { return message.Author == author })
	})
	testkit.WaitFor(t, func() bool {
		var open int
		if err := server.DB.QueryRow("SELECT COUNT(*) FROM sessions WHERE ended_at IS NULL").Scan(&open); err != nil {
			t.Fatal(err)
		}
		return open == 0
	})
}

// fixTools makes each tool of the Checkup page give the same path and version in each run. The directory of the fake
// Harness commands comes first in the PATH of the agents, so the programs there hide the programs of the machine.
// The fake npm registry gives a fixed newest version of the critical tools.
func fixTools(t *testing.T, dataDir string) {
	t.Helper()
	harnesses := filepath.Join(dataDir, "harnesses")
	for program, output := range map[string]string{
		"git":    "git version 2.50.1\n",
		"dsh":    "0.2.1-rc.4\n",
		"claude": "2.1.284 (Claude Code)\n",
	} {
		testkit.InstallFakeProgram(t, harnesses, program, output)
	}
	t.Setenv("CLAUDE_CODE_EXECUTABLE", filepath.Join(harnesses, "claude"))
	registry := testkit.NewFakeNPM(t)
	registry.SetVersion("@agentclientprotocol/claude-agent-acp", "0.5.0")
	registry.SetVersion("@anthropic-ai/claude-code", "2.1.300")
	registry.SetVersion("@deepseek-ai/dsh", "0.2.1-rc.5")
	was := engine.NPMRegistry
	engine.NPMRegistry = registry.URL
	t.Cleanup(func() { engine.NPMRegistry = was })
}

// addTurnUsage adds the turns of the Usage screen on the 7 days that end on 2026-10-15, the date that the screenshots
// test sets. It runs after fixTimes, which moves the turns of the fake agents before these 7 days. The first turn is
// before the 7 days too. The turns of devin have no cost. The turns use the sessions that exist, because a new
// session changes the ids of the later sessions.
func addTurnUsage(t *testing.T, server *testserver.Server) {
	t.Helper()
	rows, err := server.DB.Query("SELECT id FROM sessions ORDER BY id LIMIT 4")
	if err != nil {
		t.Fatal(err)
	}
	var sessions []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		sessions = append(sessions, id)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if err := rows.Close(); err != nil {
		t.Fatal(err)
	}
	// Session 2 (antigravity) has no context, so the group shows a mean of the sessions with a value.
	for index, context := range map[int]struct{ used, size int64 }{
		0: {412000, 1000000},
		1: {180000, 200000},
		3: {95000, 200000},
	} {
		if _, err := server.DB.Exec("UPDATE sessions SET context_used = ?, context_size = ? WHERE id = ?",
			context.used, context.size, sessions[index]); err != nil {
			t.Fatal(err)
		}
	}
	type turn struct {
		harness, model, reported, effort, role, repository, startedAt string
		input, output, cacheRead, cacheWrite                          int64
		cost                                                          sql.NullFloat64
	}
	price := func(cost float64) sql.NullFloat64 { return sql.NullFloat64{Float64: cost, Valid: true} }
	turns := []turn{
		{"claude-code", "sonnet", "claude-sonnet-5-5", "high", engine.ImplementerRole, "owner/shop", "2026-10-08T10:00:00Z", 11000, 2900, 190000, 16000, price(0.55)},
		{"claude-code", "sonnet", "claude-sonnet-5-5", "high", engine.ImplementerRole, "owner/shop", "2026-10-09T10:00:00Z", 12000, 3400, 210000, 18000, price(0.62)},
		{"claude-code", "sonnet", "claude-sonnet-5-5", "high", engine.ImplementerRole, "owner/shop", "2026-10-10T11:00:00Z", 20000, 5100, 340000, 25000, price(1.04)},
		{"claude-code", "opus", "claude-opus-5-5", "medium", engine.LeadRole, "owner/shop", "2026-10-11T12:00:00Z", 9000, 2500, 120000, 15000, price(2.10)},
		{"claude-code", "sonnet", "claude-sonnet-5-5", "high", engine.ImplementerRole, "owner/shop", "2026-10-12T09:30:00Z", 8000, 2100, 150000, 9000, price(0.41)},
		{"claude-code", "sonnet", "claude-sonnet-5-5", "low", engine.ReviewerRole, "plants/garden", "2026-10-12T15:00:00Z", 6000, 1500, 90000, 7000, price(0.28)},
		{"claude-code", "sonnet", "claude-sonnet-5-5", "high", engine.ImplementerRole, "owner/shop", "2026-10-13T14:00:00Z", 31000, 7800, 520000, 40000, price(1.58)},
		{"claude-code", "opus", "claude-opus-5-5", "medium", engine.LeadRole, "owner/shop", "2026-10-14T16:00:00Z", 14000, 3900, 210000, 22000, price(3.45)},
		{"claude-code", "sonnet", "claude-sonnet-5-5", "low", engine.ReviewerRole, "plants/garden", "2026-10-14T10:00:00Z", 7000, 1800, 110000, 8000, price(0.33)},
		{"claude-code", "sonnet", "claude-sonnet-5-5", "high", engine.ImplementerRole, "owner/shop", "2026-10-15T08:00:00Z", 15000, 4300, 260000, 21000, price(0.83)},
		{"devin", "swe-1.5", "", "", engine.ImplementerRole, "plants/garden", "2026-10-10T13:00:00Z", 18000, 4200, 52000, 6000, sql.NullFloat64{}},
		{"devin", "swe-1.5", "", "", engine.ImplementerRole, "plants/garden", "2026-10-13T11:00:00Z", 22000, 5600, 71000, 8000, sql.NullFloat64{}},
		{"devin", "swe-1.5", "", "", engine.ImplementerRole, "plants/garden", "2026-10-15T10:00:00Z", 9000, 2300, 33000, 3000, sql.NullFloat64{}},
	}
	for i, turn := range turns {
		organization, _, _ := strings.Cut(turn.repository, "/")
		if _, err := server.DB.Exec(`INSERT INTO turn_usage (session, workstream, organization, repository, role, harness, model,
			reported_model, effort, started_at, ended_at, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd)
			VALUES (?, 12, ?, ?, ?, ?, ?, nullif(?, ''), nullif(?, ''), ?, ?, ?, ?, ?, ?, ?)`,
			sessions[i%len(sessions)], organization, turn.repository, turn.role, turn.harness, turn.model, turn.reported, turn.effort,
			turn.startedAt, turn.startedAt, turn.input, turn.output, turn.cacheRead, turn.cacheWrite, turn.cost); err != nil {
			t.Fatal(err)
		}
	}
}

// addSkillUses adds the skill uses and the copied skills of the tab "Skills" on the 7 days that end on 2026-10-15. It
// runs after fixTimes, which moves the rows of the fake agents before these 7 days. The rows use the sessions that
// exist, because a new session changes the ids of the later sessions. The skill write-issue is copied and never used.
func addSkillUses(t *testing.T, server *testserver.Server) {
	t.Helper()
	rows, err := server.DB.Query("SELECT id FROM sessions ORDER BY id LIMIT 4")
	if err != nil {
		t.Fatal(err)
	}
	var sessions []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		sessions = append(sessions, id)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if err := rows.Close(); err != nil {
		t.Fatal(err)
	}
	type use struct {
		session                                  int
		harness, role, repository, skill, source string
		at                                       string
	}
	uses := []use{
		{0, "claude-code", engine.LeadRole, "owner/shop", "mobius-local-state", "mobius", "2026-10-11T12:00:00Z"},
		{0, "claude-code", engine.LeadRole, "owner/shop", "mobius-local-state", "mobius", "2026-10-13T12:00:00Z"},
		{1, "claude-code", engine.LeadRole, "owner/shop", "mobius-local-state", "mobius", "2026-10-14T16:00:00Z"},
		{2, "claude-code", engine.ImplementerRole, "owner/shop", "mobius-local-state", "mobius", "2026-10-12T09:30:00Z"},
		{3, "claude-code", engine.ImplementerRole, "owner/shop", "mobius-local-state", "mobius", "2026-10-15T08:00:00Z"},
		{2, "claude-code", engine.ImplementerRole, "owner/shop", "frontend-design", "harness", "2026-10-13T14:00:00Z"},
		{3, "claude-code", engine.ImplementerRole, "owner/shop", "frontend-design", "harness", "2026-10-15T08:30:00Z"},
		{0, "devin", engine.ImplementerRole, "plants/garden", "commit", "harness", "2026-10-10T13:00:00Z"},
		{1, "devin", engine.ImplementerRole, "plants/garden", "commit", "harness", "2026-10-13T11:00:00Z"},
		{1, "devin", engine.ImplementerRole, "plants/garden", "commit", "harness", "2026-10-15T10:00:00Z"},
	}
	for _, use := range uses {
		organization, _, _ := strings.Cut(use.repository, "/")
		if _, err := server.DB.Exec(`INSERT INTO skill_uses (session, organization, repository, role, harness, skill, source, used_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			sessions[use.session], organization, use.repository, use.role, use.harness, use.skill, use.source, use.at); err != nil {
			t.Fatal(err)
		}
	}
	type copied struct {
		session                              int
		harness, role, repository, skill, at string
	}
	skills := []copied{
		{0, "claude-code", engine.LeadRole, "owner/shop", "mobius-local-state", "2026-10-11T12:00:00Z"},
		{1, "claude-code", engine.LeadRole, "owner/shop", "mobius-local-state", "2026-10-14T16:00:00Z"},
		{2, "claude-code", engine.ImplementerRole, "owner/shop", "mobius-local-state", "2026-10-12T09:30:00Z"},
		{3, "claude-code", engine.ImplementerRole, "owner/shop", "mobius-local-state", "2026-10-15T08:00:00Z"},
		{0, "claude-code", engine.LeadRole, "owner/shop", "write-issue", "2026-10-11T12:00:00Z"},
		{1, "claude-code", engine.LeadRole, "owner/shop", "write-issue", "2026-10-14T16:00:00Z"},
		{2, "claude-code", engine.ImplementerRole, "owner/shop", "write-issue", "2026-10-12T09:30:00Z"},
		{3, "claude-code", engine.ImplementerRole, "owner/shop", "write-issue", "2026-10-15T08:00:00Z"},
	}
	for _, skill := range skills {
		organization, _, _ := strings.Cut(skill.repository, "/")
		if _, err := server.DB.Exec(`INSERT INTO session_skills (session, organization, repository, role, harness, skill, copied_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)`,
			sessions[skill.session], organization, skill.repository, skill.role, skill.harness, skill.skill, skill.at); err != nil {
			t.Fatal(err)
		}
	}
}

// addStepTimes adds the steps and the task states of the tab "Times" on the 8 days that end on 2026-10-15. It runs after
// fixTimes, which moves the rows of the fake agents before these days. The rows use the sessions and the tasks that
// exist, because a new session or a new issue changes the ids of the later ones. A direct insert of a task state keeps
// the trigger of tasks out.
func addStepTimes(t *testing.T, server *testserver.Server) {
	t.Helper()
	ids := func(query string, count int) []int64 {
		rows, err := server.DB.Query(query)
		if err != nil {
			t.Fatal(err)
		}
		var ids []int64
		for rows.Next() {
			var id int64
			if err := rows.Scan(&id); err != nil {
				t.Fatal(err)
			}
			ids = append(ids, id)
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		if err := rows.Close(); err != nil {
			t.Fatal(err)
		}
		if len(ids) < count {
			t.Fatalf("%q gives %d rows, want %d", query, len(ids), count)
		}
		return ids
	}
	sessions := ids("SELECT id FROM sessions ORDER BY id LIMIT 4", 4)
	tasks := ids("SELECT id FROM tasks ORDER BY id LIMIT 3", 3)
	ended := func(startedAt string, seconds int64) time.Time {
		started, err := time.Parse(time.RFC3339, startedAt)
		if err != nil {
			t.Fatal(err)
		}
		return started.Add(time.Duration(seconds) * time.Second)
	}

	type step struct {
		kind, harness, model, effort, role, repository, startedAt string
		seconds, attempt                                          int64
		result                                                    string
	}
	steps := []step{
		{"queue", "claude-code", "sonnet", "high", engine.ImplementerRole, "owner/shop", "2026-10-08T09:50:00Z", 90, 0, ""},
		{"prepare", "claude-code", "sonnet", "high", engine.ImplementerRole, "owner/shop", "2026-10-08T10:00:00Z", 14, 0, ""},
		{"check", "claude-code", "sonnet", "high", engine.ImplementerRole, "owner/shop", "2026-10-08T10:20:00Z", 312, 1, "fail"},
		{"check", "claude-code", "sonnet", "high", engine.ImplementerRole, "owner/shop", "2026-10-08T10:30:00Z", 287, 2, ""},
		{"push", "claude-code", "sonnet", "high", engine.ImplementerRole, "owner/shop", "2026-10-08T10:36:00Z", 4, 0, ""},
		{"ci", "claude-code", "sonnet", "high", engine.ImplementerRole, "owner/shop", "2026-10-08T10:40:00Z", 540, 0, ""},
		{"queue", "claude-code", "sonnet", "high", engine.ImplementerRole, "owner/shop", "2026-10-09T09:55:00Z", 45, 0, ""},
		{"check", "claude-code", "sonnet", "high", engine.ImplementerRole, "owner/shop", "2026-10-09T10:20:00Z", 301, 1, ""},
		{"ci", "claude-code", "sonnet", "high", engine.ImplementerRole, "owner/shop", "2026-10-09T10:40:00Z", 610, 0, "fail"},
		{"queue", "claude-code", "sonnet", "high", engine.ImplementerRole, "owner/shop", "2026-10-10T10:40:00Z", 1260, 0, ""},
		{"check_slot", "claude-code", "sonnet", "high", engine.ImplementerRole, "owner/shop", "2026-10-10T10:45:00Z", 75, 0, ""},
		{"low_load", "claude-code", "sonnet", "high", engine.ImplementerRole, "owner/shop", "2026-10-10T10:46:00Z", 120, 0, ""},
		{"check", "claude-code", "sonnet", "high", engine.ImplementerRole, "owner/shop", "2026-10-10T11:10:00Z", 905, 1, "timeout"},
		{"pull", "claude-code", "sonnet", "high", engine.ImplementerRole, "owner/shop", "2026-10-10T11:30:00Z", 6, 0, ""},
		{"push", "claude-code", "sonnet", "high", engine.ImplementerRole, "owner/shop", "2026-10-10T11:31:00Z", 5, 0, ""},
		{"queue", "devin", "swe-1.5", "", engine.ImplementerRole, "plants/garden", "2026-10-10T12:50:00Z", 33, 0, ""},
		{"check", "devin", "swe-1.5", "", engine.ImplementerRole, "plants/garden", "2026-10-10T13:20:00Z", 450, 1, ""},
		{"ci", "devin", "swe-1.5", "", engine.ImplementerRole, "plants/garden", "2026-10-10T13:40:00Z", 380, 0, ""},
		{"queue", "claude-code", "sonnet", "high", engine.ImplementerRole, "owner/shop", "2026-10-12T09:00:00Z", 70, 0, ""},
		{"check", "claude-code", "sonnet", "high", engine.ImplementerRole, "owner/shop", "2026-10-12T09:40:00Z", 295, 1, ""},
		{"ci", "claude-code", "sonnet", "high", engine.ImplementerRole, "owner/shop", "2026-10-12T10:00:00Z", 8400, 0, ""},
		{"queue", "claude-code", "sonnet", "low", engine.ReviewerRole, "plants/garden", "2026-10-12T14:50:00Z", 22, 0, ""},
		{"queue", "devin", "swe-1.5", "", engine.ImplementerRole, "plants/garden", "2026-10-13T10:55:00Z", 51, 0, ""},
		{"check", "devin", "swe-1.5", "", engine.ImplementerRole, "plants/garden", "2026-10-13T11:20:00Z", 640, 1, "fail"},
		{"check", "devin", "swe-1.5", "", engine.ImplementerRole, "plants/garden", "2026-10-13T11:40:00Z", 700, 2, ""},
		{"ci", "devin", "swe-1.5", "", engine.ImplementerRole, "plants/garden", "2026-10-13T12:00:00Z", 1020, 0, "stopped"},
		{"queue", "claude-code", "sonnet", "low", engine.ReviewerRole, "plants/garden", "2026-10-14T09:55:00Z", 140, 0, ""},
		{"queue", "claude-code", "sonnet", "high", engine.ImplementerRole, "owner/shop", "2026-10-15T07:50:00Z", 55, 0, ""},
		{"check", "claude-code", "sonnet", "high", engine.ImplementerRole, "owner/shop", "2026-10-15T08:20:00Z", 320, 1, ""},
		{"push", "claude-code", "sonnet", "high", engine.ImplementerRole, "owner/shop", "2026-10-15T08:30:00Z", 3, 0, ""},
	}
	for i, step := range steps {
		organization, _, _ := strings.Cut(step.repository, "/")
		if _, err := server.DB.Exec(`INSERT INTO step_times (kind, session, task, issue, workstream, organization, repository, role,
			harness, model, effort, started_at, ended_at, attempt, result)
			VALUES (?, ?, ?, 41, 12, ?, ?, ?, ?, ?, nullif(?, ''), ?, ?, nullif(?, 0), nullif(?, ''))`,
			step.kind, sessions[i%len(sessions)], tasks[i%len(tasks)], organization, step.repository, step.role, step.harness,
			step.model, step.effort, step.startedAt, ended(step.startedAt, step.seconds).Format(time.RFC3339Nano), step.attempt,
			step.result); err != nil {
			t.Fatal(err)
		}
	}

	type state struct {
		state, startedAt, harness, model, effort string
		seconds                                  int64
	}
	states := []state{
		{"dispatched", "2026-10-08T09:40:00Z", "", "", "", 600},
		{"queued", "2026-10-08T09:50:00Z", "claude-code", "sonnet", "high", 90},
		{"working", "2026-10-08T10:00:00Z", "claude-code", "sonnet", "high", 2400},
		{"checks", "2026-10-08T10:40:00Z", "claude-code", "sonnet", "high", 540},
		{"approval", "2026-10-08T10:50:00Z", "claude-code", "sonnet", "high", 10800},
		{"dispatched", "2026-10-09T09:40:00Z", "", "", "", 900},
		{"working", "2026-10-09T10:00:00Z", "claude-code", "sonnet", "high", 3300},
		{"approval", "2026-10-09T11:00:00Z", "", "", "", 187200},
		{"queued", "2026-10-10T10:40:00Z", "claude-code", "sonnet", "high", 1260},
		{"working", "2026-10-10T11:00:00Z", "claude-code", "sonnet", "high", 5400},
		{"needs_human", "2026-10-10T12:30:00Z", "claude-code", "sonnet", "high", 14400},
		{"queued", "2026-10-10T12:50:00Z", "devin", "swe-1.5", "", 33},
		{"working", "2026-10-10T13:00:00Z", "devin", "swe-1.5", "", 2700},
		{"checks", "2026-10-10T13:40:00Z", "devin", "swe-1.5", "", 380},
		{"working", "2026-10-12T09:00:00Z", "claude-code", "sonnet", "high", 4200},
		{"checks", "2026-10-12T10:00:00Z", "claude-code", "sonnet", "high", 8400},
		{"ready_for_review", "2026-10-12T12:20:00Z", "claude-code", "sonnet", "high", 25200},
		{"queued", "2026-10-13T10:55:00Z", "devin", "swe-1.5", "", 51},
		{"working", "2026-10-13T11:00:00Z", "devin", "swe-1.5", "", 3600},
		{"approval", "2026-10-14T09:00:00Z", "", "", "", 7200},
		{"working", "2026-10-15T08:00:00Z", "claude-code", "sonnet", "high", 1800},
	}
	for i, state := range states {
		repository := "owner/shop"
		if state.harness == "devin" || i%5 == 4 {
			repository = "plants/garden"
		}
		organization, _, _ := strings.Cut(repository, "/")
		session := sql.NullInt64{Int64: sessions[i%len(sessions)], Valid: state.harness != ""}
		role := sql.NullString{String: engine.ImplementerRole, Valid: state.harness != ""}
		if _, err := server.DB.Exec(`INSERT INTO task_states (task, state, issue, workstream, organization, repository, session,
			role, harness, model, effort, started_at, ended_at)
			VALUES (?, ?, 41, 12, ?, ?, ?, ?, nullif(?, ''), nullif(?, ''), nullif(?, ''), ?, ?)`,
			tasks[i%len(tasks)], state.state, organization, repository, session, role, state.harness, state.model, state.effort,
			state.startedAt, ended(state.startedAt, state.seconds).Format(time.RFC3339Nano)); err != nil {
			t.Fatal(err)
		}
	}
}

// addQuality adds the ended tasks of the tab "Quality" on five of the 7 days that end on 2026-10-15. They are in
// owner/quality, so the other screens do not show them. Only the working state starts in these days, so the tab "Times"
// reads no other state of these tasks. The turns start before these days, so the tab "Cost" reads none of them.
// sonnet has tasks on Oct 10, Oct 11 and Oct 15, and swe-1.5 has tasks on Oct 12 and Oct 13. Thus each model has two
// days in a row, and the chart has a gap on Oct 14.
func addQuality(t *testing.T, server *testserver.Server) {
	t.Helper()
	at := func(value string, minutes int) string {
		parsed, err := time.Parse(time.RFC3339, value)
		if err != nil {
			t.Fatal(err)
		}
		return parsed.Add(time.Duration(minutes) * time.Minute).Format(time.RFC3339Nano)
	}
	type qualityTask struct {
		issue                                      int64
		harness, model, effort, working, ended     string
		merged                                     bool
		reviewers, implementers, needsHuman, asked int
		input, output, cacheRead, cacheWrite       int64
		cost                                       float64
	}
	tasks := []qualityTask{
		{80, "claude-code", "sonnet", "high", "2026-10-10T08:00:00Z", "2026-10-10T12:00:00Z", true, 1, 4, 1, 1, 1000, 200, 3000, 400, 1},
		{83, "claude-code", "sonnet", "high", "2026-10-11T09:00:00Z", "2026-10-11T12:30:00Z", true, 2, 2, 0, 0, 800, 150, 2400, 300, 0.6},
		{81, "devin", "swe-1.5", "", "2026-10-12T14:00:00Z", "2026-10-12T18:00:00Z", false, 1, 1, 0, 0, 2000, 400, 5000, 600, 2},
		{84, "devin", "swe-1.5", "", "2026-10-13T07:00:00Z", "2026-10-13T09:00:00Z", false, 2, 2, 0, 0, 1200, 250, 3500, 450, 1.4},
		{82, "claude-code", "sonnet", "high", "2026-10-15T06:00:00Z", "2026-10-15T10:00:00Z", true, 1, 3, 0, 0, 500, 100, 1500, 200, 0.5},
	}
	for _, task := range tasks {
		result, err := server.DB.Exec(`INSERT INTO tasks (repository, workstream_repository, issue, workstream, state, dispatched_at)
			VALUES ('owner/quality', 'owner/quality', ?, 0, 'ended', ?)`, task.issue, task.working)
		if err != nil {
			t.Fatal(err)
		}
		id, err := result.LastInsertId()
		if err != nil {
			t.Fatal(err)
		}
		addSession := func(role, startedAt, endedAt, reason string) int64 {
			result, err := server.DB.Exec(`INSERT INTO sessions (role, harness, model, effort, organization, repository,
				workstream_repository, workstream, issue, started_at, ended_at, end_reason)
				VALUES (?, ?, ?, nullif(?, ''), 'owner', 'owner/quality', 'owner/quality', 0, ?, ?, ?, ?)`,
				role, task.harness, task.model, task.effort, task.issue, startedAt, endedAt, reason)
			if err != nil {
				t.Fatal(err)
			}
			session, err := result.LastInsertId()
			if err != nil {
				t.Fatal(err)
			}
			return session
		}
		var implementer int64
		for i := range task.implementers {
			session := addSession(engine.ImplementerRole, at(task.working, 10*i), at(task.working, 10*i+5), "done")
			if i == 0 {
				implementer = session
			}
		}
		for i := range task.reviewers {
			addSession(engine.ReviewerRole, at(task.ended, -30-10*i), at(task.ended, -20-10*i), "done")
		}
		if task.needsHuman > 0 {
			_, err = server.DB.Exec(`INSERT INTO task_states (task, state, issue, workstream, organization, repository,
				started_at, ended_at) VALUES (?, 'needs_human', ?, 0, 'owner', 'owner/quality', ?, ?)`,
				id, task.issue, "2026-09-01T00:20:00Z", "2026-09-01T00:30:00Z")
			if err != nil {
				t.Fatal(err)
			}
		}
		if task.asked > 0 {
			_, err = server.DB.Exec(`INSERT INTO task_states (task, state, issue, workstream, organization, repository,
				started_at, ended_at) VALUES (?, 'asked', ?, 0, 'owner', 'owner/quality', ?, ?)`,
				id, task.issue, "2026-09-01T00:40:00Z", "2026-09-01T00:50:00Z")
			if err != nil {
				t.Fatal(err)
			}
		}
		for _, state := range []struct{ name, startedAt, endedAt string }{
			{"dispatched", "2026-09-01T00:00:00Z", "2026-09-01T00:10:00Z"},
			{"working", task.working, task.ended},
			{"approval", "2026-09-01T01:00:00Z", task.ended},
		} {
			session := sql.NullInt64{}
			role := sql.NullString{}
			if state.name == "working" {
				session = sql.NullInt64{Int64: implementer, Valid: true}
				role = sql.NullString{String: engine.ImplementerRole, Valid: true}
				_, err = server.DB.Exec(`INSERT INTO task_states (task, state, issue, workstream, organization, repository,
					session, role, harness, model, effort, started_at, ended_at)
					VALUES (?, ?, ?, 0, 'owner', 'owner/quality', ?, ?, ?, ?, nullif(?, ''), ?, ?)`,
					id, state.name, task.issue, session, role, task.harness, task.model, task.effort,
					state.startedAt, state.endedAt)
			} else {
				_, err = server.DB.Exec(`INSERT INTO task_states (task, state, issue, workstream, organization, repository,
					session, role, harness, model, effort, started_at, ended_at)
					VALUES (?, ?, ?, 0, 'owner', 'owner/quality', ?, ?, null, null, null, ?, ?)`,
					id, state.name, task.issue, session, role, state.startedAt, state.endedAt)
			}
			if err != nil {
				t.Fatal(err)
			}
		}
		if _, err := server.DB.Exec(`INSERT INTO turn_usage (session, task, workstream, organization, repository, role,
			harness, model, effort, started_at, ended_at, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd)
			VALUES (?, ?, 0, 'owner', 'owner/quality', ?, ?, ?, nullif(?, ''), '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z',
			?, ?, ?, ?, ?)`,
			implementer, id, engine.ImplementerRole, task.harness, task.model, task.effort,
			task.input, task.output, task.cacheRead, task.cacheWrite, task.cost); err != nil {
			t.Fatal(err)
		}
		if task.merged {
			if _, err := server.DB.Exec(`INSERT INTO lead_events (repository, workstream, issue_repository, issue, kind,
				payload, time, delivered_at) VALUES ('owner/quality', 0, 'owner/quality', ?, 'end', ?, ?, ?)`,
				task.issue, fmt.Sprintf("%s end of #%d \"Quality task\": pull request #%d merged.", task.ended, task.issue, task.issue+100),
				task.ended, task.ended); err != nil {
				t.Fatal(err)
			}
		}
	}
}

// fixTimes gives one fixed time to each time that the UI shows, so each run gives the same screenshots. An event text
// starts with its time in the format of the engine.
func fixTimes(t *testing.T, server *testserver.Server, github *testkit.FakeGitHub) {
	t.Helper()
	github.SetCreatedAt("owner/shop", 12, 1790587800)
	github.SetCreatedAt("plants/garden", 30, 1790587800)
	for _, query := range []string{
		"UPDATE device_logins SET created_at = ?1",
		"UPDATE sessions SET started_at = ?1, ended_at = iif(ended_at IS NULL, NULL, ?1)",
		"UPDATE transcript SET time = ?1",
		"UPDATE turn_usage SET started_at = ?1, ended_at = ?1",
		"UPDATE skill_uses SET used_at = ?1",
		"UPDATE session_skills SET copied_at = ?1",
		"UPDATE step_times SET started_at = ?1, ended_at = ?1",
		"UPDATE task_states SET started_at = ?1, ended_at = ?1",
		"UPDATE chat_messages SET time = ?1, delivered_at = iif(delivered_at IS NULL, NULL, ?1), stopped_at = iif(stopped_at IS NULL, NULL, ?1), cancelled_at = iif(cancelled_at IS NULL, NULL, ?1)",
		"UPDATE inbox_items SET time = ?1",
		"UPDATE memory_versions SET time = ?1",
		"UPDATE workstreams SET created_at = ?1",
	} {
		if _, err := server.DB.Exec(query, "2026-09-28T09:30:00Z"); err != nil {
			t.Fatal(err)
		}
	}
	// The engine retries a failed message after 5 minutes, so a failure time in the past would start a chat in the test.
	if _, err := server.DB.Exec("UPDATE chat_messages SET failed_at = '2100-09-28T09:30:00Z' WHERE failed_at IS NOT NULL"); err != nil {
		t.Fatal(err)
	}
	if _, err := server.DB.Exec("UPDATE chat_messages SET text = '2026-09-28 09:30 UTC' || substr(text, 21) WHERE author = 'Event' AND text LIKE '____-__-__ __:__ UTC %'"); err != nil {
		t.Fatal(err)
	}
}

// keepImplementer starts the task of the issue with mobius:ready, and waits until the Implementer round of the task
// ends, the engine keeps its Harness session, the task waits for the Lead, and the event ready_for_approval exists. StartCheckNow ends the wait of its check for a low load. The engine
// clock fixes the time of the close of the kept session. The events of the dispatch and the Record of the Start leave
// the chat of the Workstream, so the chat shows no message. The programs of the agents find the fake git first, so the script of the fake
// Implementer runs /usr/bin/git.
func keepImplementer(t *testing.T, server *testserver.Server, github *testkit.FakeGitHub, repository string, workstream, issue int64) {
	t.Helper()
	github.AddLabel(repository, issue, "mobius:ready", "owner")
	testkit.WaitFor(t, func() bool {
		nodes, err := server.Engine.Tree(t.Context(), repository, workstream)
		if err != nil {
			t.Fatal(err)
		}
		for _, node := range nodes {
			if node.Session.Issue.Int64 != issue {
				continue
			}
			if !node.KeptUntil.IsZero() {
				return true
			}
			if node.Session.QueueReason.String == "waits for a low load" {
				_, _ = server.Engine.StartCheckNow(t.Context(), node.Session.ID)
			}
		}
		return false
	})
	testkit.WaitFor(t, func() bool {
		var state string
		if err := server.DB.QueryRow("SELECT state FROM tasks WHERE repository = ? AND issue = ?", repository, issue).Scan(&state); err != nil {
			t.Fatal(err)
		}
		return state == "approval"
	})
	testkit.WaitFor(t, func() bool {
		var events int
		if err := server.DB.QueryRow("SELECT COUNT(*) FROM lead_events WHERE repository = ? AND issue = ? AND kind = 'ready_for_approval'", repository, issue).Scan(&events); err != nil {
			t.Fatal(err)
		}
		return events > 0
	})
	for _, query := range []string{
		"DELETE FROM chat_messages WHERE id IN (SELECT chat_message FROM lead_events WHERE repository = ?1 AND issue = ?2)",
		"DELETE FROM lead_events WHERE repository = ?1 AND issue = ?2",
	} {
		if _, err := server.DB.Exec(query, repository, issue); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := server.DB.Exec("DELETE FROM chat_messages WHERE author = 'Record' AND repository = ?1 AND workstream = ?2 AND text LIKE ?3", repository, workstream, fmt.Sprintf("@owner started #%d %%", issue)); err != nil {
		t.Fatal(err)
	}
}

// setNeedsHuman moves the task to needs_human, gives its issue mobius:needs-human and removes mobius:working, because the
// SQL move adds no change of the state labels. The Tasks panel shows mobius:working before mobius:needs-human when
// the issue has both. The Worker of the task stays. The poll resumes the task for a comment of a trusted user, and for
// a removal of the label by a trusted user, that is newer than needs_human_at. The fake GitHub dates its events from its
// own clock, which runs ahead of the wall clock. Thus needs_human_at is one hour after the clock of the fake GitHub, and
// no event of the fixture resumes the task.
func setNeedsHuman(t *testing.T, server *testserver.Server, github *testkit.FakeGitHub, task int64) {
	t.Helper()
	since := github.Now().Add(time.Hour).UTC().Format(time.RFC3339Nano)
	if _, err := server.DB.Exec("UPDATE tasks SET state = 'needs_human', needs_human_at = ? WHERE id = ?", since, task); err != nil {
		t.Fatal(err)
	}
	var issue int64
	if err := server.DB.QueryRow("SELECT issue FROM tasks WHERE id = ?", task).Scan(&issue); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(github.Labels("owner/shop", issue), "mobius:needs-human") {
		github.AddLabel("owner/shop", issue, "mobius:needs-human", testkit.AppSlug+"[bot]")
	}
	if slices.Contains(github.Labels("owner/shop", issue), "mobius:working") {
		github.RemoveLabel("owner/shop", issue, "mobius:working", testkit.AppSlug+"[bot]")
	}
}

// implementerSpec adds a queued task of the issue number of the Workstream owner/shop#12, and gives the spec of its
// Implementer.
func implementerSpec(t *testing.T, server *testserver.Server, number int64) engine.Spec {
	t.Helper()
	queuedAt := time.Now().UTC().Format(time.RFC3339Nano)
	result, err := server.DB.Exec(`INSERT INTO tasks (repository, workstream_repository, issue, workstream, state, dispatched_at, queued_at, state_at)
		VALUES ('owner/shop', 'owner/shop', ?1, 12, 'queued', ?2, ?2, ?2)`, number, queuedAt)
	if err != nil {
		t.Fatal(err)
	}
	task, err := result.LastInsertId()
	if err != nil {
		t.Fatal(err)
	}
	return engine.Spec{
		Role:         engine.ImplementerRole,
		Organization: "owner",
		Repository:   "owner/shop",
		Workstream:   12,
		Issue:        sql.NullInt64{Int64: number, Valid: true},
		Task:         task,
		Dir:          t.TempDir(),
	}
}
