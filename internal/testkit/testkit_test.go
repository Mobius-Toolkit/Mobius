package testkit

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/coder/acp-go-sdk"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/runner"
)

func TestMain(m *testing.M) {
	Main(m)
}

func TestTheRunnerStartsTheFakeAgentOfAFakeHarness(t *testing.T) {
	dataDir := t.TempDir()
	work := t.TempDir()
	InstallFakeAgent(t, dataDir, `
[options]
model = ["sonnet", "opus"]
thought_level = ["low", "high"]
mode = ["default", "bypassPermissions"]

[[prompts]]
reply = ["Hello."]
shell = "pwd"
`)
	harnesses := filepath.Join(dataDir, "harnesses")
	probe, err := runner.StartProbe(context.Background(), config.ClaudeCode, work, dataDir, harnesses+":"+os.Getenv("PATH"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(probe.Close)

	if err := probe.Configure(context.Background(), "opus", "low"); err != nil {
		t.Fatal(err)
	}
	result, err := probe.Prompt(context.Background(), "Hi.")
	if err != nil {
		t.Fatal(err)
	}

	if result.StopReason != acp.StopReasonEndTurn {
		t.Errorf("stop reason = %s", result.StopReason)
	}
}

func TestWaitForValueGivesTheValueOfTheFirstTrueCheck(t *testing.T) {
	calls := 0

	got := WaitForValue(t, func() (int, bool) {
		calls++
		return calls, calls == 3
	})

	if got != 3 {
		t.Errorf("value = %d", got)
	}
}
