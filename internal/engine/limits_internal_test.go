package engine

import (
	"database/sql"
	"testing"
	"time"

	"github.com/coder/acp-go-sdk"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
)

var limitNow = time.Date(2026, 9, 28, 10, 0, 0, 0, time.UTC)

func TestClaudeCodeTakesTheResetTimeOfTheUsageUpdate(t *testing.T) {
	t.Parallel()
	limit := acp.NewRequestError(-32603, "Internal error", map[string]any{"errorKind": "rate_limit"})
	hint := time.Date(2026, 9, 28, 13, 0, 0, 0, time.UTC)

	if until, ok := detect(config.ClaudeCode, limit, hint, limitNow); !ok || !until.Equal(hint) {
		t.Errorf("until = %v, %v", until, ok)
	}
}

func TestClaudeCodeReadsTheResetTimeInTheText(t *testing.T) {
	t.Parallel()
	limit := acp.NewRequestError(-32603, "Claude usage limit reached. Your limit resets 3pm.", map[string]any{"errorKind": "rate_limit"})
	early := acp.NewRequestError(-32603, "Your limit resets 9:30am", map[string]any{"errorKind": "rate_limit"})

	if until, ok := detect(config.ClaudeCode, limit, time.Time{}, limitNow); !ok || !until.Equal(time.Date(2026, 9, 28, 15, 0, 0, 0, time.UTC)) {
		t.Errorf("until = %v, %v", until, ok)
	}
	if until, ok := detect(config.ClaudeCode, early, time.Time{}, limitNow); !ok || !until.Equal(time.Date(2026, 9, 29, 9, 30, 0, 0, time.UTC)) {
		t.Errorf("until = %v, %v", until, ok)
	}
}

func TestClaudeCodeWithNoTimeWaits30MinutesAndAnotherErrorIsNoLimit(t *testing.T) {
	t.Parallel()
	limit := acp.NewRequestError(-32603, "Rate limit", map[string]any{"errorKind": "rate_limit"})
	other := acp.NewRequestError(-32603, "Internal error", map[string]any{"errorKind": "overloaded"})

	if until, ok := detect(config.ClaudeCode, limit, time.Time{}, limitNow); !ok || !until.Equal(limitNow.Add(30*time.Minute)) {
		t.Errorf("until = %v, %v", until, ok)
	}
	if until, ok := detect(config.ClaudeCode, other, time.Time{}, limitNow); ok {
		t.Errorf("until = %v", until)
	}
}

func TestAntigravityReadsTheDaysAndHours(t *testing.T) {
	t.Parallel()
	limit := &acp.RequestError{Code: -32603, Message: "Usage Limit Reached. Your quota will reset in 2 days, 3 hours."}
	other := &acp.RequestError{Code: -32603, Message: "Model is busy"}

	if until, ok := detect(config.Antigravity, limit, time.Time{}, limitNow); !ok || !until.Equal(time.Date(2026, 9, 30, 13, 0, 0, 0, time.UTC)) {
		t.Errorf("until = %v, %v", until, ok)
	}
	if until, ok := detect(config.Antigravity, other, time.Time{}, limitNow); ok {
		t.Errorf("until = %v", until)
	}
}

func TestResetInReadsMinutesAndSeconds(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 11, 3, 10, 0, 0, 0, time.UTC)
	if got := resetIn("Your limit will reset in 35 minutes, 32 seconds.", now); !got.Equal(now.Add(35*time.Minute + 32*time.Second)) {
		t.Errorf("got = %v", got)
	}
	if got := resetIn("Your limit will reset in 45 seconds.", now); !got.Equal(now.Add(45 * time.Second)) {
		t.Errorf("got = %v", got)
	}
}

func TestDevinTakesTheRetryTimeAndWaits30MinutesWithNoTime(t *testing.T) {
	t.Parallel()
	limit := acp.NewRequestError(-32011, "Rate limited", map[string]any{"retryAfterSeconds": 600})
	noTime := &acp.RequestError{Code: -32011, Message: "Rate limited"}
	other := acp.NewRequestError(-32603, "Internal error", map[string]any{"retryAfterSeconds": 600})

	if until, ok := detect(config.Devin, limit, time.Time{}, limitNow); !ok || !until.Equal(limitNow.Add(10*time.Minute)) {
		t.Errorf("until = %v, %v", until, ok)
	}
	if until, ok := detect(config.Devin, noTime, time.Time{}, limitNow); !ok || !until.Equal(limitNow.Add(30*time.Minute)) {
		t.Errorf("until = %v, %v", until, ok)
	}
	if until, ok := detect(config.Devin, other, time.Time{}, limitNow); ok {
		t.Errorf("until = %v", until)
	}
}

func TestDSHWaits30MinutesOnABalanceOrRateLimitErrorOfAFailedTurn(t *testing.T) {
	t.Parallel()
	for _, message := range []string{
		"Internal error: turn failed: Insufficient Balance",
		"Internal error: turn failed: Rate Limit Reached",
		"Internal error: turn failed: DeepSeek Messages request failed (429)",
		"Internal error: turn failed: DeepSeek Messages request failed (402)",
		"Internal error: turn failed: llm-deepseek: Your quota exceeded",
		"Internal error: turn failed: llm-deepseek: out of credits",
	} {
		limit := &acp.RequestError{Code: -32603, Message: message}

		if until, ok := detect(config.DSH, limit, time.Time{}, limitNow); !ok || !until.Equal(limitNow.Add(noTimeWait)) {
			t.Errorf("%q: until = %v, %v", message, until, ok)
		}
	}
}

func TestDSHHasNoLimitOnAnotherErrorOrAnotherCode(t *testing.T) {
	t.Parallel()
	for _, limit := range []*acp.RequestError{
		{Code: -32603, Message: "Internal error: turn failed: fetch failed"},
		{Code: -32603, Message: "Internal error: turn failed: llm-deepseek: no API key for provider route \"deepseek-official\""},
		{Code: -32603, Message: "Insufficient Balance"},
		{Code: -32011, Message: "Internal error: turn failed: Insufficient Balance"},
	} {
		if until, ok := detect(config.DSH, limit, time.Time{}, limitNow); ok {
			t.Errorf("%+v: until = %v", limit, until)
		}
	}
}

func TestCodexWaits30MinutesOnTheUsageLimitExceededErrorAndTakesNoTimeFromTheMessage(t *testing.T) {
	t.Parallel()
	limit := acp.NewRequestError(-32603, "You've hit your usage limit. Try again at 3:45 PM.", map[string]any{"codexErrorInfo": "usageLimitExceeded"})

	if until, ok := detect(config.Codex, limit, limitNow.Add(time.Hour), limitNow); !ok || !until.Equal(limitNow.Add(noTimeWait)) {
		t.Errorf("until = %v, %v", until, ok)
	}
}

func TestCodexHasNoLimitOnAnotherErrorInfoAnotherCodeOrNoData(t *testing.T) {
	t.Parallel()
	for _, limit := range []*acp.RequestError{
		acp.NewRequestError(-32603, "Usage limit", map[string]any{"codexErrorInfo": "serverOverloaded"}),
		{Code: -32603, Message: "Usage limit exceeded"},
		acp.NewRequestError(-32011, "Usage limit", map[string]any{"codexErrorInfo": "usageLimitExceeded"}),
		acp.NewRequestError(-32603, "Usage limit", map[string]any{"errorKind": "rate_limit"}),
	} {
		if until, ok := detect(config.Codex, limit, time.Time{}, limitNow); ok {
			t.Errorf("%+v: until = %v", limit, until)
		}
	}
}

func TestAResetTimeThatJustPassedGivesTheWaitWithNoTimeAndALaterOneMovesToTheNextDay(t *testing.T) {
	t.Parallel()
	limit := acp.NewRequestError(-32603, "Your limit resets 10am", map[string]any{"errorKind": "rate_limit"})
	justPassed := limitNow.Add(30 * time.Second)
	hoursLater := limitNow.Add(3 * time.Hour)

	if until, ok := detect(config.ClaudeCode, limit, time.Time{}, justPassed); !ok || !until.Equal(justPassed.Add(noTimeWait)) {
		t.Errorf("until = %v, %v", until, ok)
	}
	if until, ok := detect(config.ClaudeCode, limit, time.Time{}, hoursLater); !ok || !until.Equal(time.Date(2026, 9, 29, 10, 0, 0, 0, time.UTC)) {
		t.Errorf("until = %v, %v", until, ok)
	}
}

func TestAResetTimeWithATimeZoneIsInThatTimeZone(t *testing.T) {
	text := "You've hit your session limit · resets 5:10pm (Europe/Warsaw)"
	before := time.Date(2026, 10, 8, 9, 0, 0, 0, time.UTC)
	after := time.Date(2026, 10, 8, 16, 0, 0, 0, time.UTC)
	acrossMidnight := time.Date(2026, 10, 8, 22, 30, 0, 0, time.UTC)
	want := time.Date(2026, 10, 8, 15, 10, 0, 0, time.UTC)

	if got := resetsAt(text, before); !got.Equal(want) {
		t.Errorf("before = %v", got)
	}
	if got := resetsAt(text, after); !got.Equal(want.AddDate(0, 0, 1)) {
		t.Errorf("after = %v", got)
	}
	if got := resetsAt(text, acrossMidnight); !got.Equal(want.AddDate(0, 0, 1)) {
		t.Errorf("across midnight = %v", got)
	}
	if got := resetsAt("resets 1:30am (Europe/Warsaw)", acrossMidnight); !got.Equal(time.Date(2026, 10, 8, 23, 30, 0, 0, time.UTC)) {
		t.Errorf("early morning = %v", got)
	}
}

func TestAResetTimeWithNoKnownTimeZoneIsInUTC(t *testing.T) {
	now := time.Date(2026, 10, 8, 9, 0, 0, 0, time.UTC)
	want := time.Date(2026, 10, 8, 17, 10, 0, 0, time.UTC)

	for _, text := range []string{"resets 5:10pm", "resets 5:10pm (Mars/Olympus)", "resets 5:10pm (Europe/Warsaw"} {
		if got := resetsAt(text, now); !got.Equal(want) {
			t.Errorf("%q = %v", text, got)
		}
	}
}

func TestTheUsageLimitMessageHasTheSameFormForEachHarness(t *testing.T) {
	t.Parallel()
	until := time.Date(2026, 10, 8, 15, 10, 0, 0, time.UTC)

	for _, harness := range config.Harnesses {
		want := string(harness) + " reached a usage limit. Mobius sends the prompt again at 2026-10-08 15:10 UTC."
		if got := limitText(harness, until.In(time.FixedZone("CEST", 2*60*60))); got != want {
			t.Errorf("%s: %q, want %q", harness, got, want)
		}
	}
}

func TestTheUsageLimitMessageOfASessionWithNoChatNamesTheRoleAndTheIssue(t *testing.T) {
	t.Parallel()
	until := time.Date(2026, 12, 15, 15, 0, 0, 0, time.UTC)
	issue := func(number int64) sql.NullInt64 { return sql.NullInt64{Int64: number, Valid: true} }
	tests := []struct {
		name string
		spec Spec
		want string
	}{
		{"an issue of the Workstream repository", Spec{Role: ResearcherRole, Repository: "owner/shop", WorkstreamRepository: "owner/shop", Issue: issue(41)},
			"The Researcher of #41 reached a usage limit of antigravity. Mobius sends the prompt again at 2026-12-15 15:00 UTC."},
		{"an issue of another repository", Spec{Role: ReviewerRole, Repository: "owner/api", WorkstreamRepository: "owner/shop", Issue: issue(7)},
			"The Reviewer of owner/api#7 reached a usage limit of antigravity. Mobius sends the prompt again at 2026-12-15 15:00 UTC."},
		{"no issue", Spec{Role: CuratorRole, Repository: "owner/shop", WorkstreamRepository: "owner/shop"},
			"The Curator reached a usage limit of antigravity. Mobius sends the prompt again at 2026-12-15 15:00 UTC."},
		{"a Role that is not in groups", Spec{Role: "lead_event", Repository: "owner/shop", WorkstreamRepository: "owner/shop"},
			"The lead_event reached a usage limit of antigravity. Mobius sends the prompt again at 2026-12-15 15:00 UTC."},
	}
	for _, test := range tests {
		a := &Agent{spec: test.spec, binding: config.RoleBinding{Harness: config.Antigravity}}
		got, err := a.pauseText(t.Context(), until, usageLimit)
		if err != nil || got != test.want {
			t.Errorf("%s: %q, %v, want %q", test.name, got, err, test.want)
		}
	}
}
