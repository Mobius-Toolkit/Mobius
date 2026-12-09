package engine_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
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

// The first prompt hits the usage limit, and the same prompt again does the work.
const usageLimit = `
[[prompts]]
error = { code = -32011, message = "Rate limited", data = { retryAfterSeconds = 3600 } }

[[prompts]]
reply = ["Done."]
`

// The first prompt hits the usage limit of Claude Code, and the same prompt again and the next prompt do the work.
const claudeCodeLimit = `
[[prompts]]
error = { code = -32603, message = "Rate limited", data = { errorKind = "rate_limit" } }

[[prompts]]
reply = ["Noted."]

[[prompts]]
reply = ["Noted."]
`

// The first prompt of Claude Code sends the reset time in a usage update and then hits the usage limit with another
// reset time in the text. 4102444800 is 2100-01-01 00:00:00 UTC.
const claudeCodeLimitWithResetTime = `
[[prompts]]
updates = ['{"sessionUpdate": "usage_update", "used": 78345, "size": 1000000, "_meta": {"_claude/rateLimit": {"status": "rejected", "resetsAt": 4102444800}}}']
error = { code = -32603, message = "You've hit your session limit · resets 5:10pm (Europe/Warsaw)", data = { errorKind = "rate_limit" } }
`

// The first prompt of Claude Code sends the raw text of the usage limit after the usage update with the status
// "rejected", and then hits the usage limit.
const claudeCodeLimitWithRawText = `
[[prompts]]
updates = [
  '{"sessionUpdate": "usage_update", "used": 78345, "size": 1000000, "_meta": {"_claude/rateLimit": {"status": "rejected", "resetsAt": 4102444800}}}',
  '''{"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "You've hit your session limit · resets 5:10pm (Europe/Warsaw)"}}''',
]
error = { code = -32603, message = "You've hit your session limit · resets 5:10pm (Europe/Warsaw)", data = { errorKind = "rate_limit" } }
`

// The first prompt of Claude Code hits the usage limit, the same prompt again works, and the third prompt hits the
// usage limit again.
const claudeCodeLimitTwice = `
[[prompts]]
error = { code = -32603, message = "Rate limited", data = { errorKind = "rate_limit" } }

[[prompts]]
reply = ["Noted."]

[[prompts]]
error = { code = -32603, message = "Rate limited", data = { errorKind = "rate_limit" } }

[[prompts]]
reply = ["Noted."]
`

// The first prompt of Claude Code sends a usage update with the status "rejected" and overage in use, and then the
// reply of the turn.
const claudeCodeOverage = `
[[prompts]]
updates = ['{"sessionUpdate": "usage_update", "used": 78345, "size": 1000000, "_meta": {"_claude/rateLimit": {"status": "rejected", "isUsingOverage": true}}}']
reply = ["Planned on overage."]
`

// The first prompt of Claude Code sends a usage update with the status "rejected" and ends with a reply. Then an
// autonomous turn hits the usage limit and sends the raw text, with no prompt error.
const claudeCodeAutonomousLimit = `
[[prompts]]
updates = ['{"sessionUpdate": "usage_update", "used": 78345, "size": 1000000, "_meta": {"_claude/rateLimit": {"status": "rejected"}}}']
reply = ["Planned."]
later = { after = "500ms", updates = [
  '''{"sessionUpdate": "usage_update", "used": 78345, "size": 1000000, "_meta": {"_claude/rateLimit": {"status": "rejected"}}}''',
  '''{"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "You've hit your session limit"}}''',
] }
`

const rawLimitText = "You've hit your session limit"

// chatTexts gives the texts of the chat messages of the Workstream #12 with the author.
func chatTexts(t *testing.T, server *testserver.Server, author string) []string {
	t.Helper()
	rows, err := server.DB.Query("SELECT text FROM chat_messages WHERE workstream = 12 AND author = ? ORDER BY id", author)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var texts []string
	for rows.Next() {
		var text string
		if err := rows.Scan(&text); err != nil {
			t.Fatal(err)
		}
		texts = append(texts, text)
	}
	return texts
}

// seed runs the SQL statements on the database in dataDir, as a server of an earlier run.
func seed(t *testing.T, dataDir string, statements ...string) {
	t.Helper()
	db, err := store.Open(t.Context(), filepath.Join(dataDir, "mobius.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	for _, statement := range statements {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
}

type apiPause struct {
	Harness     string         `json:"harness"`
	PausedUntil time.Time      `json:"pausedUntil"`
	Reason      string         `json:"reason"`
	Users       []apiPauseUser `json:"users"`
}

type apiPauseUser struct {
	Kind                 string `json:"kind"`
	Role                 string `json:"role"`
	Binding              string `json:"binding"`
	Repository           string `json:"repository"`
	Number               int64  `json:"number"`
	Title                string `json:"title"`
	WorkstreamRepository string `json:"workstreamRepository"`
	Workstream           int64  `json:"workstream"`
	WorkstreamTitle      string `json:"workstreamTitle"`
}

// devinUsers gives the users of the pause of Devin, and fails when no pause has the list. An empty list is no null.
func devinUsers(t *testing.T, pauses []apiPause) []apiPauseUser {
	t.Helper()
	for _, found := range pauses {
		if found.Harness == "devin" && found.Users != nil {
			return found.Users
		}
	}
	t.Fatalf("no pause of devin with users in %+v", pauses)
	return nil
}

// requireDevinUsers fails when the users of the pause of Devin are not want.
func requireDevinUsers(t *testing.T, server *testserver.Server, want ...apiPauseUser) {
	t.Helper()
	if got := devinUsers(t, apiPauses(t, server)); !reflect.DeepEqual(got, append([]apiPauseUser{}, want...)) {
		t.Errorf("users of devin = %+v, want %+v", got, want)
	}
}

// pausedDevinWithNoSession gives a pause of Devin that no open session waits for. The Implementer uses Devin.
func pausedDevinWithNoSession(t *testing.T, server *testserver.Server, fake *testkit.FakeGitHub) {
	t.Helper()
	agent := start(t, server, implementerSpec(t, server, fake, 41))
	ctx, cancel := context.WithCancel(t.Context())
	prompted := make(chan struct{})
	go func() {
		_ = agent.Prompt(ctx, "Store plans in cents.", nil)
		close(prompted)
	}()
	testkit.WaitFor(t, func() bool { _, paused := devinPause(t, server); return paused })
	cancel()
	<-prompted
	end(t, agent, "stopped")
}

// moveImplementerToClaudeCode makes the Implementer use Claude Code, so no Role uses Devin.
func moveImplementerToClaudeCode(t *testing.T, server *testserver.Server) {
	t.Helper()
	settings, err := server.Engine.Roles(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	var binding config.RoleBinding
	for _, setting := range settings {
		if setting.Role == engine.ImplementerRole {
			binding = setting.Binding
		}
	}
	binding.Harness, binding.Model = config.ClaudeCode, "haiku"
	if _, err := server.Engine.SetRole(t.Context(), engine.ImplementerRole, binding); err != nil {
		t.Fatal(err)
	}
}

// apiPauses gives the pauses through the API.
func apiPauses(t *testing.T, server *testserver.Server) []apiPause {
	t.Helper()
	status, text := send(t, server, http.MethodGet, "/api/pauses", "")
	var body struct {
		Data []apiPause `json:"data"`
	}
	if err := json.Unmarshal([]byte(text), &body); status != http.StatusOK || err != nil {
		t.Fatalf("pauses: status %d, %v: %s", status, err, text)
	}
	return body.Data
}

type pause struct {
	until string
}

// devinPause gives the pause of Devin, and false when Devin has no pause.
func devinPause(t *testing.T, server *testserver.Server) (pause, bool) {
	t.Helper()
	var found pause
	err := server.DB.QueryRow("SELECT paused_until FROM harness_pauses WHERE harness = 'devin'").Scan(&found.until)
	if errors.Is(err, sql.ErrNoRows) {
		return pause{}, false
	}
	if err != nil {
		t.Fatal(err)
	}
	return found, true
}

func TestAUsageLimitPausesTheHarnessUntilResumeNowSendsThePromptAgain(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, usageLimit)
	events := liveEvents(t, server, "pauses")
	agent := start(t, server, implementerSpec(t, server, fake, 41))
	defer end(t, agent, "done")
	before := time.Now()
	prompted := make(chan error, 1)
	go func() { prompted <- agent.Prompt(t.Context(), "Store plans in cents.", nil) }()

	found := testkit.WaitForValue(t, func() (pause, bool) { return devinPause(t, server) })
	until := parseTime(t, found.until)
	if until.Before(before.Add(59*time.Minute)) || until.After(time.Now().Add(61*time.Minute)) {
		t.Errorf("pause = %+v", found)
	}
	want := "The Implementer of #41 reached a usage limit of devin. Mobius sends the prompt again at " + until.UTC().Format("2006-01-02 15:04 UTC") + "."
	testkit.WaitFor(t, func() bool { return reflect.DeepEqual(chatTexts(t, server, "Mobius"), []string{want}) })
	started := nextEventData(t, events, func(pauses []apiPause) bool { return len(pauses) == 1 })
	if started[0].Harness != "devin" || !started[0].PausedUntil.Equal(until) {
		t.Errorf("pauses event = %+v, want devin until %v", started, until)
	}
	if got := inbox(t, server); len(got) != 0 {
		t.Errorf("inbox = %+v", got)
	}
	reason := "paused until " + until.UTC().Format("2006-01-02 15:04 UTC")
	testkit.WaitFor(t, func() bool {
		waiting := session(t, server, agent.ID())
		return waiting.QueueReason.String == reason && waiting.QueueWait.String == "paused"
	})
	requireDevinUsers(t, server,
		apiPauseUser{Kind: "role", Role: "implementer"},
		apiPauseUser{
			Kind: "session", Role: "implementer",
			Repository: shop, Number: 41,
			WorkstreamRepository: shop, Workstream: 12, WorkstreamTitle: "Integrate loyalty plans",
		})
	// The pause also holds a Worker of the paused Harness in the queue.
	second := startLater(t.Context(), server, implementerSpec(t, server, fake, 43))
	testkit.WaitFor(t, func() bool {
		return len(tree(t, server)) == 2 && tree(t, server)[1].Session.QueueReason.String == reason
	})

	if status, text := send(t, server, http.MethodPost, "/api/pauses/devin/resume", ""); status != http.StatusOK {
		t.Fatalf("resume: status %d: %s", status, text)
	}

	nextEventData(t, events, func(pauses []apiPause) bool { return len(pauses) == 0 })
	if err := <-prompted; err != nil {
		t.Fatal(err)
	}
	end(t, await(t, second), "done")
	if _, ok := devinPause(t, server); ok {
		t.Error("the pause did not end")
	}
	if got := apiPauses(t, server); len(got) != 0 {
		t.Errorf("pauses = %+v", got)
	}
	if got := session(t, server, agent.ID()); got.QueueReason.Valid {
		t.Errorf("session = %+v", got)
	}
	var prompts []string
	for _, row := range rows(t, server, agent.ID(), "prompt") {
		prompts = append(prompts, row["text"].(string))
	}
	if !reflect.DeepEqual(prompts, []string{"Store plans in cents.", "Store plans in cents."}) {
		t.Errorf("prompts = %q", prompts)
	}
	if text := reply(t, server, agent.ID()); text != "Done." {
		t.Errorf("reply = %q", text)
	}
	if status, text := send(t, server, http.MethodPost, "/api/pauses/devin/resume", ""); status != http.StatusOK {
		t.Errorf("resume of a Harness with no pause: status %d: %s", status, text)
	}
	if got := inbox(t, server); len(got) != 0 {
		t.Errorf("inbox = %+v", got)
	}
}

func TestAUsageLimitEndsWhenTheClockPassesPausedUntil(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, usageLimit)
	agent := start(t, server, implementerSpec(t, server, fake, 41))
	defer end(t, agent, "done")
	prompted := make(chan error, 1)
	go func() { prompted <- agent.Prompt(t.Context(), "Store plans in cents.", nil) }()

	found := testkit.WaitForValue(t, func() (pause, bool) { return devinPause(t, server) })
	until := parseTime(t, found.until)

	server.Engine.SetClock(func() time.Time { return until.Add(time.Second) })

	testkit.WaitFor(t, func() bool { _, paused := devinPause(t, server); return !paused })
	if err := <-prompted; err != nil {
		t.Fatal(err)
	}
	if text := reply(t, server, agent.ID()); text != "Done." {
		t.Errorf("reply = %q", text)
	}
	var prompts []string
	for _, row := range rows(t, server, agent.ID(), "prompt") {
		prompts = append(prompts, row["text"].(string))
	}
	if !reflect.DeepEqual(prompts, []string{"Store plans in cents.", "Store plans in cents."}) {
		t.Errorf("prompts = %q", prompts)
	}
}

// The first two prompts hit the usage limit, the second one with a later reset, and the same prompt again does the work.
const usageLimitTwice = `
[[prompts]]
error = { code = -32011, message = "Rate limited", data = { retryAfterSeconds = 3600 } }

[[prompts]]
error = { code = -32011, message = "Rate limited", data = { retryAfterSeconds = 7200 } }

[[prompts]]
reply = ["Done."]
`

// The first prompt hits the usage limit of Devin and of Claude Code.
const usageLimitOfTwoHarnesses = `
[[prompts]]
error = { code = -32011, message = "Rate limited", data = { errorKind = "rate_limit", retryAfterSeconds = 3600 } }

[[prompts]]
reply = ["Done."]
`

// The first prompt of dsh fails with the balance error of the DeepSeek API, and the same prompt again does the work.
const dshBalanceLimit = `
[[prompts]]
error = { code = -32603, message = "Internal error: turn failed: Insufficient Balance" }

[[prompts]]
reply = ["Done."]
`

// The first prompt of dsh fails with an error that is no usage limit.
const dshOtherError = `
[[prompts]]
error = { code = -32603, message = "Internal error: turn failed: fetch failed" }
`

func dshImplementer(cfg *config.Config) {
	cfg.Roles.Implementer = config.RoleBinding{Harness: config.DSH, Model: "opus", Effort: "high", Max: 2}
}

func dshPause(t *testing.T, server *testserver.Server) bool {
	t.Helper()
	return count(t, server, "SELECT COUNT(*) FROM harness_pauses WHERE harness = 'dsh'") == 1
}

func TestAPromptOfDSHThatFailsWithTheBalanceErrorPausesDSH(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake, dshBalanceLimit, dshImplementer)
	agent := start(t, server, implementerSpec(t, server, fake, 41))
	defer end(t, agent, "done")
	prompted := make(chan error, 1)
	go func() { prompted <- agent.Prompt(t.Context(), "Store plans in cents.", nil) }()

	testkit.WaitFor(t, func() bool { return dshPause(t, server) })

	if status, text := send(t, server, http.MethodPost, "/api/pauses/dsh/resume", ""); status != http.StatusOK {
		t.Fatalf("resume: status %d: %s", status, text)
	}
	if err := <-prompted; err != nil {
		t.Fatal(err)
	}
	if text := reply(t, server, agent.ID()); text != "Done." {
		t.Errorf("reply = %q", text)
	}
}

func TestAPromptOfDSHThatFailsWithAnotherErrorDoesNotPauseDSH(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake, dshOtherError, dshImplementer)
	agent := start(t, server, implementerSpec(t, server, fake, 41))
	defer end(t, agent, "done")

	err := agent.Prompt(t.Context(), "Store plans in cents.", nil)

	if err == nil || !strings.Contains(err.Error(), "fetch failed") {
		t.Errorf("err = %v", err)
	}
	if dshPause(t, server) {
		t.Error("dsh has a pause")
	}
}

// The first prompt of codex fails with the usage limit of Codex, and the same prompt again does the work.
const codexUsageLimit = `
[[prompts]]
error = { code = -32603, message = "You've hit your usage limit.", data = { codexErrorInfo = "usageLimitExceeded" } }

[[prompts]]
reply = ["Done."]
`

// The first prompt of codex fails with an error of Codex that is no usage limit.
const codexOtherError = `
[[prompts]]
error = { code = -32603, message = "Server overloaded.", data = { codexErrorInfo = "serverOverloaded" } }
`

func codexImplementer(cfg *config.Config) {
	cfg.Roles.Implementer = config.RoleBinding{Harness: config.Codex, Model: "gpt-5.6-terra", Effort: "low", Max: 2}
}

func codexPause(t *testing.T, server *testserver.Server) (until string, found bool) {
	t.Helper()
	err := server.DB.QueryRow("SELECT paused_until FROM harness_pauses WHERE harness = 'codex'").Scan(&until)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		t.Fatal(err)
	}
	return until, err == nil
}

func TestAPromptOfCodexThatFailsWithTheUsageLimitExceededErrorPausesCodexForThe30MinuteWait(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectScript(t, fake, codexOptions+codexUsageLimit, codexImplementer)
	agent := start(t, server, implementerSpec(t, server, fake, 41))
	defer end(t, agent, "done")
	prompted := make(chan error, 1)
	go func() { prompted <- agent.Prompt(t.Context(), "Store plans in cents.", nil) }()

	testkit.WaitFor(t, func() bool { _, found := codexPause(t, server); return found })

	until, _ := codexPause(t, server)
	if left := time.Until(parseTime(t, until)); left < 29*time.Minute || left > 30*time.Minute {
		t.Errorf("the pause ends in %v, want about 30 minutes", left)
	}
	if status, text := send(t, server, http.MethodPost, "/api/pauses/codex/resume", ""); status != http.StatusOK {
		t.Fatalf("resume: status %d: %s", status, text)
	}
	if err := <-prompted; err != nil {
		t.Fatal(err)
	}
	if text := reply(t, server, agent.ID()); text != "Done." {
		t.Errorf("reply = %q", text)
	}
}

func TestAPromptOfCodexThatFailsWithAnotherErrorInfoDoesNotPauseCodex(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectScript(t, fake, codexOptions+codexOtherError, codexImplementer)
	agent := start(t, server, implementerSpec(t, server, fake, 41))
	defer end(t, agent, "done")

	err := agent.Prompt(t.Context(), "Store plans in cents.", nil)

	if err == nil || !strings.Contains(err.Error(), "Server overloaded") {
		t.Errorf("err = %v", err)
	}
	if _, found := codexPause(t, server); found {
		t.Error("codex has a pause")
	}
}

func count(t *testing.T, server *testserver.Server, query string) int {
	t.Helper()
	var n int
	if err := server.DB.QueryRow(query).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestARetryThatHitsTheUsageLimitAgainPausesAgainWithNoSecondChatMessage(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, usageLimitTwice)
	agent := start(t, server, implementerSpec(t, server, fake, 41))
	defer end(t, agent, "done")
	prompted := make(chan error, 1)
	go func() { prompted <- agent.Prompt(t.Context(), "Store plans in cents.", nil) }()
	first := testkit.WaitForValue(t, func() (pause, bool) { return devinPause(t, server) })

	if _, err := server.Engine.Resume(t.Context(), "devin"); err != nil {
		t.Fatal(err)
	}

	testkit.WaitFor(t, func() bool {
		found, paused := devinPause(t, server)
		return paused && found.until != first.until
	})
	if got := inbox(t, server); len(got) != 0 {
		t.Errorf("inbox = %+v", got)
	}
	if n := count(t, server, "SELECT COUNT(*) FROM chat_messages WHERE author = 'Mobius'"); n != 1 {
		t.Errorf("%d chat messages", n)
	}

	if _, err := server.Engine.Resume(t.Context(), "devin"); err != nil {
		t.Fatal(err)
	}
	if err := <-prompted; err != nil {
		t.Fatal(err)
	}
}

func TestARetryThatHitsTheUsageLimitAfterARestartAddsNoChatMessage(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	until := time.Now().Add(-time.Second).UTC().Format(time.RFC3339Nano)
	server, _ := connectWith(t, fake, usageLimit, func(cfg *config.Config) {
		seed(t, cfg.DataDir, `INSERT INTO harness_pauses (harness, paused_until) VALUES ('devin', '`+until+`')`)
	})
	testkit.WaitFor(t, func() bool { _, paused := devinPause(t, server); return !paused })
	agent := start(t, server, implementerSpec(t, server, fake, 41))
	defer end(t, agent, "done")
	prompted := make(chan error, 1)
	go func() { prompted <- agent.Prompt(t.Context(), "Store plans in cents.", nil) }()

	testkit.WaitForValue(t, func() (pause, bool) { return devinPause(t, server) })

	if n := count(t, server, "SELECT COUNT(*) FROM chat_messages WHERE author = 'Mobius'"); n != 0 {
		t.Errorf("%d chat messages", n)
	}

	if _, err := server.Engine.Resume(t.Context(), "devin"); err != nil {
		t.Fatal(err)
	}
	if err := <-prompted; err != nil {
		t.Fatal(err)
	}
}

func TestARetryThatHitsTheUsageLimitAfterARestartThatFollowsTheEndOfThePauseAddsNoChatMessage(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	ended := time.Now().Add(-time.Minute).UTC().Format(time.RFC3339Nano)
	server, _ := connectWith(t, fake, usageLimit, func(cfg *config.Config) {
		seed(t, cfg.DataDir, `INSERT INTO harness_pause_ends (harness, ended_at) VALUES ('devin', '`+ended+`')`)
	})
	agent := start(t, server, implementerSpec(t, server, fake, 41))
	defer end(t, agent, "done")
	prompted := make(chan error, 1)
	go func() { prompted <- agent.Prompt(t.Context(), "Store plans in cents.", nil) }()

	testkit.WaitForValue(t, func() (pause, bool) { return devinPause(t, server) })

	if n := count(t, server, "SELECT COUNT(*) FROM chat_messages WHERE author = 'Mobius'"); n != 0 {
		t.Errorf("%d chat messages", n)
	}

	if _, err := server.Engine.Resume(t.Context(), "devin"); err != nil {
		t.Fatal(err)
	}
	if err := <-prompted; err != nil {
		t.Fatal(err)
	}
}

func TestAPauseOfAHarnessThatARoleUsesHasARoleUser(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, usageLimit)
	pausedDevinWithNoSession(t, server, fake)

	requireDevinUsers(t, server, apiPauseUser{Kind: "role", Role: "implementer"})
}

func TestAPauseOfAHarnessThatABindingOfTheImplementerUsesHasARoleUserWithTheBinding(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, usageLimit)
	pausedDevinWithNoSession(t, server, fake)
	moveImplementerToClaudeCode(t, server)
	addBinding(t, server, config.Devin, "opus", "low", 1)

	requireDevinUsers(t, server, apiPauseUser{Kind: "role", Role: "implementer", Binding: "devin · opus"})
}

func TestAPauseOfAHarnessThatNoRoleUsesAndNoSessionWaitsForHasNoUser(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, usageLimit)
	pausedDevinWithNoSession(t, server, fake)

	moveImplementerToClaudeCode(t, server)

	requireDevinUsers(t, server)
	if _, paused := devinPause(t, server); !paused {
		t.Error("the pause of devin ended")
	}
}

func TestAPauseOfAHarnessThatNoRoleUsesHasASessionUserWhileASessionWaitsForIt(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, usageLimit)
	addCopiedTask(t, server, fake, 41)
	agent := start(t, server, implementerSpec(t, server, fake, 41))
	defer end(t, agent, "done")
	go func() { _ = agent.Prompt(t.Context(), "Store plans in cents.", nil) }()
	testkit.WaitFor(t, func() bool {
		return strings.HasPrefix(session(t, server, agent.ID()).QueueReason.String, "paused until ")
	})

	moveImplementerToClaudeCode(t, server)

	requireDevinUsers(t, server, apiPauseUser{
		Kind: "session", Role: "implementer",
		Repository: shop, Number: 41, Title: "Task",
		WorkstreamRepository: shop, Workstream: 12, WorkstreamTitle: "Integrate loyalty plans",
	})
}

func TestASessionUserThatWaitsForAPauseWithAnIssueAndNoWorkstreamHasNoIssueFields(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, usageLimit)
	spec := roleSpec(t, engine.ImplementerRole)
	spec.Workstream = 0
	spec.Issue = sql.NullInt64{Int64: 41, Valid: true}
	agent := start(t, server, spec)
	defer end(t, agent, "done")
	go func() { _ = agent.Prompt(t.Context(), "Store plans in cents.", nil) }()
	testkit.WaitFor(t, func() bool {
		var reason sql.NullString
		if err := server.DB.QueryRow("SELECT queue_reason FROM sessions WHERE id = ?", agent.ID()).Scan(&reason); err != nil {
			t.Fatal(err)
		}
		return strings.HasPrefix(reason.String, "paused until ")
	})

	moveImplementerToClaudeCode(t, server)

	requireDevinUsers(t, server, apiPauseUser{Kind: "session", Role: "implementer"})
}

func TestAChangeOfTheLastRoleOfAPausedHarnessSendsThePausesEventWithNoUser(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, usageLimit)
	pausedDevinWithNoSession(t, server, fake)
	events := liveEvents(t, server, "pauses")

	moveImplementerToClaudeCode(t, server)

	changed := nextEventData(t, events, func(pauses []apiPause) bool {
		return len(pauses) == 1 && pauses[0].Users != nil && len(pauses[0].Users) == 0
	})
	if changed[0].Harness != "devin" {
		t.Errorf("pauses event = %+v", changed)
	}
}

func TestAUsageLimitOfAnotherHarnessGetsItsOwnPause(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake, usageLimitOfTwoHarnesses, keepSessionOpen)
	agent := start(t, server, implementerSpec(t, server, fake, 41))
	defer end(t, agent, "done")
	go func() { _ = agent.Prompt(t.Context(), "Store plans in cents.", nil) }()
	testkit.WaitFor(t, func() bool { _, paused := devinPause(t, server); return paused })

	sendChat(t, server, leadChat, "Plan the API")

	testkit.WaitFor(t, func() bool { return claudeCodePaused(t, server) })
	if got := apiPauses(t, server); len(got) != 2 || got[0].Harness != "claude-code" || got[1].Harness != "devin" {
		t.Errorf("pauses = %+v", got)
	}
	if got := inbox(t, server); len(got) != 0 {
		t.Errorf("inbox = %+v", got)
	}
}

func TestAPauseOfTheEarlierRunEndsAtItsTime(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	until := time.Now().Add(300 * time.Millisecond).UTC().Format(time.RFC3339Nano)
	server, _ := connectWith(t, fake, "", func(cfg *config.Config) {
		seed(t, cfg.DataDir, `INSERT INTO harness_pauses (harness, paused_until) VALUES ('devin', '`+until+`')`)
	})

	testkit.WaitFor(t, func() bool { _, paused := devinPause(t, server); return !paused })
}

func TestAUsageLimitOfTheImplementerHoldsThePullRequestUntilResume(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	limited := "[[prompts]]\nerror = { code = -32011, message = \"Rate limited\", data = { retryAfterSeconds = 3600 } }\n\n" + commits
	server, _ := connectTask(t, fake, leadStarts, limited, noChange)

	fake.AddLabel(shop, 41, "mobius:ready", "owner")

	testkit.WaitFor(t, func() bool { _, paused := devinPause(t, server); return paused })
	if len(fake.PullRequests(shop)) != 0 {
		t.Errorf("pull requests = %+v", fake.PullRequests(shop))
	}

	if _, err := server.Engine.Resume(t.Context(), "devin"); err != nil {
		t.Fatal(err)
	}

	testkit.WaitFor(t, func() bool { return len(fake.PullRequests(shop)) == 1 })
	if _, paused := devinPause(t, server); paused {
		t.Error("the pause did not end")
	}
	prompts := promptTexts(t, server, roleSessions(t, server, engine.ImplementerRole)[0].ID)
	if len(prompts) != 2 || prompts[0] != prompts[1] {
		t.Errorf("prompts = %q", prompts)
	}
}

func TestAPromptToAnOpenSessionOfAPausedHarnessWaitsForTheEndOfThePause(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, "[[prompts]]\nreply = [\"Done.\"]\n")
	agent := start(t, server, implementerSpec(t, server, fake, 41))
	defer end(t, agent, "done")
	if _, err := server.DB.Exec(`INSERT INTO harness_pauses (harness, paused_until) VALUES ('devin', '2099-01-01T00:00:00Z')`); err != nil {
		t.Fatal(err)
	}
	prompted := make(chan error, 1)
	go func() { prompted <- agent.Prompt(t.Context(), "Store plans in cents.", nil) }()

	testkit.WaitFor(t, func() bool {
		return strings.HasPrefix(session(t, server, agent.ID()).QueueReason.String, "paused until 2099-01-01")
	})
	if got := promptTexts(t, server, agent.ID()); len(got) != 0 {
		t.Errorf("prompts during the pause = %q", got)
	}

	if _, err := server.Engine.Resume(t.Context(), "devin"); err != nil {
		t.Fatal(err)
	}

	if err := <-prompted; err != nil {
		t.Fatal(err)
	}
	if got := promptTexts(t, server, agent.ID()); !reflect.DeepEqual(got, []string{"Store plans in cents."}) {
		t.Errorf("prompts after the pause = %q", got)
	}
}

func TestASuccessfulPromptKeepsAPauseThatStartedDuringThePrompt(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	dir := t.TempDir()
	started, release := filepath.Join(dir, "started"), filepath.Join(dir, "release")
	server, _ := connect(t, fake, "[[prompts]]\nshell = \"touch "+started+"; until [ -f "+release+" ]; do sleep 0.05; done\"\n")
	agent := start(t, server, implementerSpec(t, server, fake, 41))
	defer end(t, agent, "done")
	done := make(chan error, 1)
	go func() { done <- agent.Prompt(t.Context(), "Store plans in cents.", nil) }()
	testkit.WaitFor(t, func() bool { _, err := os.Stat(started); return err == nil })
	for _, statement := range []string{
		`INSERT INTO harness_pauses (harness, paused_until) VALUES ('devin', '2099-01-01T00:00:00Z')`,
	} {
		if _, err := server.DB.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}

	if err := os.WriteFile(release, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}

	if _, paused := devinPause(t, server); !paused {
		t.Error("the pause ended")
	}
}

func TestAnEventForAPausedLeadGoesToThatLeadAfterThePause(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake, claudeCodeLimit, keepSessionOpen)
	sendChat(t, server, leadChat, "Plan the API")
	testkit.WaitFor(t, func() bool { return claudeCodePaused(t, server) })
	dispatchTask(fake, 41, "Add plan model")
	testkit.WaitFor(t, func() bool { return len(undelivered(t, server)) == 1 })
	if got := chatSessions(t, server, leadChat, engine.LeadRole); len(got) != 1 || len(promptTexts(t, server, got[0].ID)) != 1 {
		t.Errorf("sessions = %+v", got)
	}

	if _, err := server.Engine.Resume(t.Context(), "claude-code"); err != nil {
		t.Fatal(err)
	}

	prompts := testkit.WaitForValue(t, func() ([]string, bool) {
		prompts := leadPrompts(t, server)
		return prompts, len(prompts) == 3 && eventDelivered(t, server)
	})
	if prompts[0] != prompts[1] || !strings.HasPrefix(prompts[2], noTodos+"# Event\n\n") || !strings.Contains(prompts[2], " dispatch of #41 ") {
		t.Errorf("prompts = %q", prompts)
	}
	if got := chatSessions(t, server, leadChat, engine.LeadRole); len(got) != 1 {
		t.Errorf("sessions = %+v", got)
	}
}

func TestAnImplementerSessionWithAFreeBindingOfAnotherHarnessTellsInTheChatThatTheTaskContinuesOnAnotherHarness(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, usageLimit)
	addBinding(t, server, config.ClaudeCode, "sonnet", "high", 1)
	agent := start(t, server, implementerSpec(t, server, fake, 41))
	defer end(t, agent, "moved")
	prompted := make(chan error, 1)
	go func() { prompted <- agent.Prompt(t.Context(), "Store plans in cents.", nil) }()

	found := testkit.WaitForValue(t, func() (pause, bool) { return devinPause(t, server) })
	until := parseTime(t, found.until)
	want := "The Implementer of #41 reached a usage limit of devin. The task continues on another Harness. devin has a pause until " + until.UTC().Format("2006-01-02 15:04 UTC") + "."
	testkit.WaitFor(t, func() bool { return reflect.DeepEqual(chatTexts(t, server, "Mobius"), []string{want}) })
	if err := <-prompted; err == nil {
		t.Error("the prompt did not end with a move")
	}
	next := start(t, server, implementerSpec(t, server, fake, 41))
	defer end(t, next, "done")
	requireSession(t, server, next, "claude-code sonnet")
}

func TestAClaudeCodePauseEndsAtTheResetTimeOfTheUsageUpdate(t *testing.T) {
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake, claudeCodeLimitWithResetTime, keepSessionOpen)

	sendChat(t, server, leadChat, "Plan the API")

	until := testkit.WaitForValue(t, func() (string, bool) {
		var until string
		err := server.DB.QueryRow("SELECT paused_until FROM harness_pauses WHERE harness = 'claude-code'").Scan(&until)
		return until, err == nil
	})
	if got := parseTime(t, until); !got.Equal(time.Date(2100, 1, 1, 0, 0, 0, 0, time.UTC)) {
		t.Errorf("until = %v", got)
	}
}

func TestAClaudeCodeUsageLimitShowsTheMobiusMessageAndNotTheRawText(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake, claudeCodeLimitWithRawText, keepSessionOpen)

	sendChat(t, server, leadChat, "Plan the API")

	want := "claude-code reached a usage limit. Mobius sends the prompt again at 2100-01-01 00:00 UTC."
	testkit.WaitFor(t, func() bool { return len(chatTexts(t, server, "Mobius")) == 1 })
	if got := chatTexts(t, server, "Mobius"); got[0] != want {
		t.Errorf("chat = %q, want %q", got, want)
	}
	if got := inbox(t, server); len(got) != 0 {
		t.Errorf("inbox = %+v", got)
	}
	lead := chatSessions(t, server, leadChat, engine.LeadRole)[0].ID
	if got := chatTexts(t, server, "Lead"); len(got) != 0 {
		t.Errorf("Lead chat messages = %q", got)
	}
	if got := reply(t, server, lead); !strings.Contains(got, rawLimitText) {
		t.Errorf("the Transcript reply = %q", got)
	}
}

func TestTheChatOfALeadThatWaitsForAPauseGivesTheEndOfThePauseUntilThePauseEnds(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake, claudeCodeLimitWithRawText, keepSessionOpen)
	chats := liveEvents(t, server, "chat")

	sendChat(t, server, leadChat, "Plan the API")

	want := time.Date(2100, 1, 1, 0, 0, 0, 0, time.UTC)
	paused := nextEventData(t, chats, func(state chatState) bool { return state.PausedUntil != nil })
	if !paused.Writing || !paused.PausedUntil.Equal(want) {
		t.Errorf("event = %+v", paused)
	}
	view := chatView(t, server, leadChat)
	if !view.Writing || view.PausedUntil == nil || !view.PausedUntil.Equal(want) {
		t.Errorf("view = %+v", view)
	}

	testkit.WaitFor(t, func() bool { return claudeCodePaused(t, server) })
	if _, err := server.Engine.Resume(t.Context(), "claude-code"); err != nil {
		t.Fatal(err)
	}

	nextEventData(t, chats, func(state chatState) bool { return state.PausedUntil == nil })
	if view := chatView(t, server, leadChat); view.PausedUntil != nil {
		t.Errorf("view = %+v", view)
	}
}

func TestALeadThatStartsDuringThePauseOfAnotherSessionWaitsAndSendsNoPrompt(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake, claudeCodeLimitWithRawText, keepSessionOpen)
	pauseClaudeCode(t, server)

	sendChat(t, server, leadChat, "Plan the API")

	session := waitForLeadPause(t, server)
	if got := promptTexts(t, server, session.ID); len(got) != 0 {
		t.Errorf("prompts = %q", got)
	}
	if got := chatTexts(t, server, "Mobius"); len(got) != 0 {
		t.Errorf("chat = %q", got)
	}
	if got := chatTexts(t, server, "Lead"); len(got) != 0 {
		t.Errorf("Lead chat messages = %q", got)
	}
}

func TestALeadThatHitsTheUsageLimitAgainAfterThePauseGetsTheMobiusMessageAgain(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake, claudeCodeLimitTwice, keepSessionOpen)
	sendChat(t, server, leadChat, "Plan the API")
	testkit.WaitFor(t, func() bool { return len(chatTexts(t, server, "Mobius")) == 1 })
	testkit.WaitFor(t, func() bool { return claudeCodePaused(t, server) })
	if _, err := server.Engine.Resume(t.Context(), "claude-code"); err != nil {
		t.Fatal(err)
	}
	testkit.WaitFor(t, func() bool { return len(chatTexts(t, server, "Lead")) == 1 })
	testkit.WaitFor(t, func() bool { return !claudeCodePaused(t, server) })

	sendChat(t, server, leadChat, "Plan the UI")

	testkit.WaitFor(t, func() bool { return len(chatTexts(t, server, "Mobius")) == 2 })
	if got := inbox(t, server); len(got) != 0 {
		t.Errorf("inbox = %+v", got)
	}
}

func TestAClaudeCodeReplyWithOverageInUseShowsInTheChat(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake, claudeCodeOverage, keepSessionOpen)

	sendChat(t, server, leadChat, "Plan the API")

	testkit.WaitFor(t, func() bool { return reflect.DeepEqual(chatTexts(t, server, "Lead"), []string{"Planned on overage."}) })
}

func TestTheRawUsageLimitTextOfAnAutonomousTurnShowsInTheChat(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake, claudeCodeAutonomousLimit, keepSessionOpen)

	sendChat(t, server, leadChat, "Plan the API")

	testkit.WaitFor(t, func() bool {
		texts := chatTexts(t, server, "Lead")
		return len(texts) > 0 && strings.Contains(texts[len(texts)-1], rawLimitText)
	})
}

func claudeCodePaused(t *testing.T, server *testserver.Server) bool {
	t.Helper()
	var n int
	if err := server.DB.QueryRow("SELECT COUNT(*) FROM harness_pauses WHERE harness = 'claude-code'").Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n > 0
}

// The first prompt of Claude Code sends the raw text of the usage limit with no usage update before it, and then hits
// the usage limit. The same prompt again does the work.
const claudeCodeLimitTextOnly = `
[[prompts]]
updates = ['''{"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "You've hit your session limit · resets 5:10pm (Europe/Warsaw)"}}''']
error = { code = -32603, message = "Rate limited", data = { errorKind = "rate_limit" } }

[[prompts]]
reply = ["Noted."]
`

// The same as claudeCodeLimitWithRawText, and the same prompt again does the work.
const claudeCodeLimitWithRawTextThenWork = claudeCodeLimitWithRawText + `
[[prompts]]
reply = ["Noted."]
`

// ownerMessageDelivered gives the delivery time of the first message of the Owner in the chat of the Workstream #12,
// and false when the message has no delivery time.
func ownerMessageDelivered(t *testing.T, server *testserver.Server) bool {
	t.Helper()
	var deliveredAt sql.NullString
	if err := server.DB.QueryRow("SELECT delivered_at FROM chat_messages WHERE workstream = 12 AND author = 'Owner' ORDER BY id LIMIT 1").Scan(&deliveredAt); err != nil {
		t.Fatal(err)
	}
	return deliveredAt.Valid
}

func TestAUsageLimitTurnShowsOnlyTheMobiusMessageAndDeliversTheOwnerMessageAfterThePause(t *testing.T) {
	t.Parallel()
	for name, script := range map[string]string{
		"a chunk after the usage update": claudeCodeLimitWithRawTextThenWork,
		"a chunk with no usage update":   claudeCodeLimitTextOnly,
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			fake := testkit.NewFakeGitHub(t)
			server, _ := connectWith(t, fake, script, keepSessionOpen)

			sendChat(t, server, leadChat, "Plan the API")

			testkit.WaitFor(t, func() bool { return len(chatTexts(t, server, "Mobius")) == 1 })
			testkit.WaitFor(t, func() bool { return claudeCodePaused(t, server) })
			if got := chatTexts(t, server, "Lead"); len(got) != 0 {
				t.Errorf("Lead chat messages = %q", got)
			}
			if ownerMessageDelivered(t, server) {
				t.Error("the Owner message has a delivery time while the turn waits for the end of the pause")
			}
			lead := chatSessions(t, server, leadChat, engine.LeadRole)[0].ID
			if got := reply(t, server, lead); !strings.Contains(got, rawLimitText) {
				t.Errorf("the Transcript reply = %q", got)
			}

			if _, err := server.Engine.Resume(t.Context(), "claude-code"); err != nil {
				t.Fatal(err)
			}

			testkit.WaitFor(t, func() bool { return ownerMessageDelivered(t, server) })
			testkit.WaitFor(t, func() bool { return reflect.DeepEqual(chatTexts(t, server, "Lead"), []string{"Noted."}) })
			if got := chatTexts(t, server, "Mobius"); len(got) != 1 {
				t.Errorf("Mobius chat messages = %q", got)
			}
		})
	}
}

func TestATurnWithNoUsageLimitDeliversTheOwnerMessage(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake, claudeCodeOverage, keepSessionOpen)

	sendChat(t, server, leadChat, "Plan the API")

	testkit.WaitFor(t, func() bool { return ownerMessageDelivered(t, server) })
}

// The first prompt hits the usage limit of Antigravity in the reply text with no error, and the second prompt works.
const antigravityLimitReply = `
[[prompts]]
reply = ["""Usage Limit Reached

You have reached your current quota for this period. Your limit will reset in 35 minutes, 32 seconds."""]

[[prompts]]
reply = ["Done."]
`

// The first prompt of Antigravity has reply text, a usage update and failed tool calls before the limit text, and the
// second prompt works.
const antigravityLimitAfterLongTurn = `
[[prompts]]
updates = [
  '{"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "I run the checks."}}',
  '{"sessionUpdate": "usage_update", "used": 1, "size": 2}',
  '{"sessionUpdate": "tool_call", "toolCallId": "call-1", "title": "Bash", "kind": "execute", "status": "pending"}',
  '{"sessionUpdate": "tool_call_update", "toolCallId": "call-1", "status": "failed"}',
  '{"sessionUpdate": "tool_call_update", "toolCallId": "call-2", "status": "failed"}',
  '{"sessionUpdate": "tool_call_update", "toolCallId": "call-3", "status": "failed"}',
]
reply = ["""Usage Limit Reached

You have reached your current quota for this period. Your limit will reset in 18 hours, 9 minutes."""]

[[prompts]]
reply = ["Done."]
`

// The prompt of Antigravity has the limit text after other text in the reply, with no error.
const antigravityReplyWithLimitInBody = `
[[prompts]]
reply = ["""Here is the answer:
Usage Limit Reached
Everything is fine."""]
`

func TestAnAntigravityLimitReplyPausesTheHarnessUntilTheResetTime(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake, antigravityLimitReply, func(cfg *config.Config) {
		cfg.Roles.Implementer = config.RoleBinding{Harness: config.Antigravity, Model: "gemini-3-pro", Max: 2}
	})
	agent := start(t, server, implementerSpec(t, server, fake, 41))
	defer end(t, agent, "done")
	before := time.Now().UTC()
	prompted := make(chan error, 1)
	go func() { prompted <- agent.Prompt(t.Context(), "Store plans in cents.", nil) }()

	until := testkit.WaitForValue(t, func() (string, bool) {
		var until string
		err := server.DB.QueryRow("SELECT paused_until FROM harness_pauses WHERE harness = 'antigravity'").Scan(&until)
		return until, err == nil
	})
	gotUntil := parseTime(t, until)
	if gotUntil.Before(before.Add(35*time.Minute+30*time.Second)) || gotUntil.After(time.Now().UTC().Add(35*time.Minute+35*time.Second)) {
		t.Errorf("until = %v, before = %v", gotUntil, before)
	}

	wantMobius := "The Implementer of #41 reached a usage limit of antigravity. Mobius sends the prompt again at " + gotUntil.UTC().Format("2006-01-02 15:04 UTC") + "."
	testkit.WaitFor(t, func() bool { return reflect.DeepEqual(chatTexts(t, server, "Mobius"), []string{wantMobius}) })

	if got := agent.ReplyText(); got != "" {
		t.Errorf("reply before resume = %q", got)
	}

	if _, err := server.Engine.Resume(t.Context(), "antigravity"); err != nil {
		t.Fatal(err)
	}
	if err := <-prompted; err != nil {
		t.Fatal(err)
	}

	var prompts []string
	for _, row := range rows(t, server, agent.ID(), "prompt") {
		prompts = append(prompts, row["text"].(string))
	}
	if !reflect.DeepEqual(prompts, []string{"Store plans in cents.", "Store plans in cents."}) {
		t.Errorf("prompts = %q", prompts)
	}
	if got := agent.ReplyText(); got != "Done." {
		t.Errorf("reply = %q", got)
	}
}

func TestAnAntigravityLimitAfterReplyTextAndFailedToolCallsPausesTheHarness(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake, antigravityLimitAfterLongTurn, func(cfg *config.Config) {
		cfg.Roles.Implementer = config.RoleBinding{Harness: config.Antigravity, Model: "gemini-3-pro", Max: 2}
	})
	agent := start(t, server, implementerSpec(t, server, fake, 41))
	defer end(t, agent, "done")
	before := time.Now().UTC()
	prompted := make(chan error, 1)
	go func() { prompted <- agent.Prompt(t.Context(), "Store plans in cents.", nil) }()

	until := testkit.WaitForValue(t, func() (string, bool) {
		var until string
		err := server.DB.QueryRow("SELECT paused_until FROM harness_pauses WHERE harness = 'antigravity'").Scan(&until)
		return until, err == nil
	})
	gotUntil := parseTime(t, until)
	wait := 18*time.Hour + 9*time.Minute
	if gotUntil.Before(before.Add(wait)) || gotUntil.After(time.Now().UTC().Add(wait+5*time.Second)) {
		t.Errorf("until = %v, before = %v", gotUntil, before)
	}

	if _, err := server.Engine.Resume(t.Context(), "antigravity"); err != nil {
		t.Fatal(err)
	}
	if err := <-prompted; err != nil {
		t.Fatal(err)
	}

	var prompts []string
	for _, row := range rows(t, server, agent.ID(), "prompt") {
		prompts = append(prompts, row["text"].(string))
	}
	if !reflect.DeepEqual(prompts, []string{"Store plans in cents.", "Store plans in cents."}) {
		t.Errorf("prompts = %q", prompts)
	}
	if got := agent.ReplyText(); got != "Done." {
		t.Errorf("reply = %q", got)
	}
}

func TestAnAntigravityLimitTurnWritesNoReplyToTheChat(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake, antigravityLimitReply, func(cfg *config.Config) {
		cfg.Roles.Lead = config.RoleBinding{Harness: config.Antigravity, Model: "gemini-3-pro", Max: 2}
	})

	sendChat(t, server, leadChat, "Plan the API")

	testkit.WaitFor(t, func() bool { return antigravityPaused(t, server) })
	if got := chatTexts(t, server, "Lead"); len(got) != 0 {
		t.Errorf("Lead chat messages = %q", got)
	}

	if _, err := server.Engine.Resume(t.Context(), "antigravity"); err != nil {
		t.Fatal(err)
	}

	testkit.WaitFor(t, func() bool { return reflect.DeepEqual(chatTexts(t, server, "Lead"), []string{"Done."}) })
}

func antigravityPaused(t *testing.T, server *testserver.Server) bool {
	t.Helper()
	var n int
	if err := server.DB.QueryRow("SELECT COUNT(*) FROM harness_pauses WHERE harness = 'antigravity'").Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n > 0
}

func TestAnAntigravityReplyWithUsageLimitAfterOtherTextGivesNoPause(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake, antigravityReplyWithLimitInBody, func(cfg *config.Config) {
		cfg.Roles.Implementer = config.RoleBinding{Harness: config.Antigravity, Model: "gemini-3-pro", Max: 2}
	})
	agent := start(t, server, implementerSpec(t, server, fake, 41))
	defer end(t, agent, "done")

	if err := agent.Prompt(t.Context(), "Check quota", nil); err != nil {
		t.Fatal(err)
	}

	var count int
	if err := server.DB.QueryRow("SELECT COUNT(*) FROM harness_pauses WHERE harness = 'antigravity'").Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Errorf("pauses count = %d", count)
	}
	want := "Here is the answer:\nUsage Limit Reached\nEverything is fine."
	if got := agent.ReplyText(); got != want {
		t.Errorf("reply = %q, want %q", got, want)
	}
}

// pauseClaudeCode pauses Claude Code with no end that a test reaches.
func pauseClaudeCode(t *testing.T, server *testserver.Server) {
	t.Helper()
	if _, err := server.DB.Exec(`INSERT INTO harness_pauses (harness, paused_until) VALUES ('claude-code', '2099-01-01T00:00:00Z')`); err != nil {
		t.Fatal(err)
	}
}

// waitForLeadPause waits until the only Lead session of the chat waits for the pause of Claude Code.
func waitForLeadPause(t *testing.T, server *testserver.Server) store.Session {
	t.Helper()
	return testkit.WaitForValue(t, func() (store.Session, bool) {
		sessions := chatSessions(t, server, leadChat, engine.LeadRole)
		if len(sessions) == 0 {
			return store.Session{}, false
		}
		return sessions[0], strings.HasPrefix(sessions[0].QueueReason.String, "paused until 2099-01-01")
	})
}

func TestAnIdleLeadOfAPausedHarnessClosesWithNoSavePrompt(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	dir := t.TempDir()
	started, release := filepath.Join(dir, "started"), filepath.Join(dir, "release")
	server, _ := connect(t, fake, "[[prompts]]\nreply = [\"Planned.\"]\nshell = \"touch "+started+"; until [ -f "+release+" ]; do sleep 0.05; done\"\n")
	sendChat(t, server, leadChat, "Plan the API")
	testkit.WaitFor(t, func() bool { _, err := os.Stat(started); return err == nil })
	pauseClaudeCode(t, server)

	if err := os.WriteFile(release, nil, 0o600); err != nil {
		t.Fatal(err)
	}

	session := endedChatSession(t, server, 0)
	if session.EndReason.String != "idle" {
		t.Errorf("end reason = %q", session.EndReason.String)
	}
	if got := promptTexts(t, server, session.ID); len(got) != 1 || !strings.Contains(got[0], "Plan the API") {
		t.Errorf("prompts = %q", got)
	}
	if !claudeCodePaused(t, server) {
		t.Error("the pause ended")
	}
}

func TestASaveTurnThatHitsTheUsageLimitSetsThePauseAndClosesTheSessionWithOneSavePrompt(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, `
[[prompts]]
when = "Save in the Workstream memory"
error = { code = -32603, message = "Rate limited", data = { errorKind = "rate_limit" } }

[[prompts]]
reply = ["Planned."]

[[prompts]]
reply = ["Noted."]
`)

	sendChat(t, server, leadChat, "Plan the API")

	session := endedChatSession(t, server, 0)
	if session.EndReason.String != "idle" {
		t.Errorf("end reason = %q", session.EndReason.String)
	}
	if got := promptTexts(t, server, session.ID); len(got) != 2 || !strings.Contains(got[0], "Plan the API") || got[1] != savePrompt {
		t.Errorf("prompts = %q", got)
	}
	if !claudeCodePaused(t, server) {
		t.Error("the save prompt did not set the pause")
	}
	if got := chatTexts(t, server, "Mobius"); len(got) != 0 {
		t.Errorf("chat = %q", got)
	}
}

func TestAMessageToAnOpenLeadOfAPausedHarnessWaitsForTheEndOfThePause(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake, `
[[prompts]]
when = "A second question"
reply = ["Second answer."]

[[prompts]]
reply = ["First answer."]
`, keepSessionOpen)
	sendChat(t, server, leadChat, "A first question")
	testkit.WaitFor(t, func() bool { return slices.Equal(leadMessages(t, server), []string{"First answer."}) })
	pauseClaudeCode(t, server)

	sendChat(t, server, leadChat, "A second question")

	session := waitForLeadPause(t, server)
	if got := promptTexts(t, server, session.ID); len(got) != 1 {
		t.Errorf("prompts during the pause = %q", got)
	}

	if _, err := server.Engine.Resume(t.Context(), "claude-code"); err != nil {
		t.Fatal(err)
	}

	testkit.WaitFor(t, func() bool { return slices.Equal(leadMessages(t, server), []string{"First answer.", "Second answer."}) })
	if got := promptTexts(t, server, session.ID); len(got) != 2 || !strings.HasSuffix(got[1], "A second question") {
		t.Errorf("prompts after the pause = %q", got)
	}
	if got := chatSessions(t, server, leadChat, engine.LeadRole); len(got) != 1 || got[0].QueueReason.Valid {
		t.Errorf("sessions = %+v", got)
	}
}

func TestAnEventForAnOpenLeadOfAPausedHarnessWaitsForTheEndOfThePause(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake, `
[[prompts]]
when = "dispatch of #41"
reply = ["Seen one."]

[[prompts]]
reply = ["First answer."]
`, keepSessionOpen)
	sendChat(t, server, leadChat, "A first question")
	testkit.WaitFor(t, func() bool { return slices.Equal(leadMessages(t, server), []string{"First answer."}) })
	pauseClaudeCode(t, server)

	dispatchTask(fake, 41, "Add plan model")

	session := waitForLeadPause(t, server)
	if got := promptTexts(t, server, session.ID); len(got) != 1 {
		t.Errorf("prompts during the pause = %q", got)
	}

	if _, err := server.Engine.Resume(t.Context(), "claude-code"); err != nil {
		t.Fatal(err)
	}

	testkit.WaitFor(t, func() bool { return eventDelivered(t, server) })
	if got := promptTexts(t, server, session.ID); len(got) != 2 || !strings.Contains(got[1], " dispatch of #41 ") {
		t.Errorf("prompts after the pause = %q", got)
	}
}

func TestTheWaitTurnOfAnIdleLeadWaitsForTheEndOfThePauseAndAQueuedMessageCancelsIt(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	dir := t.TempDir()
	started, release := filepath.Join(dir, "started"), filepath.Join(dir, "release")
	server, _ := connect(t, fake, `
[[prompts]]
when = "A second question"
reply = ["Second answer."]

[[prompts]]
updates = ['`+asyncAgentStart+`']
reply = ["A helper starts."]
shell = "touch `+started+`; until [ -f `+release+` ]; do sleep 0.05; done"

[[prompts]]
reply = ["The helper result."]
call = { tool = "background_state", arguments = { state = "done" } }
`)
	sendChat(t, server, leadChat, "Start a helper")
	testkit.WaitFor(t, func() bool { _, err := os.Stat(started); return err == nil })
	pauseClaudeCode(t, server)
	if err := os.WriteFile(release, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	waitForLeadPause(t, server)

	sendChat(t, server, leadChat, "A second question")

	testkit.WaitFor(t, func() bool { return server.Engine.ChatQueued(leadChat) == 0 })
	session := waitForLeadPause(t, server)
	if got := promptTexts(t, server, session.ID); len(got) != 1 {
		t.Errorf("prompts during the pause = %q", got)
	}

	if _, err := server.Engine.Resume(t.Context(), "claude-code"); err != nil {
		t.Fatal(err)
	}

	testkit.WaitFor(t, func() bool { return len(promptTexts(t, server, session.ID)) >= 2 })
	if got := promptTexts(t, server, session.ID); got[1] != noTodos+"A second question" {
		t.Errorf("prompts after the pause = %q", got)
	}
}
