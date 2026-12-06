package engine_test

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/runner"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

const checkSlotReason = "waits for a check slot"

// commitCentsOnce is commitCents for a session that can run again on a worktree that has the commit.
const commitCentsOnce = "shell = '''echo cents > plan.txt && git add plan.txt && { git diff --cached --quiet || git commit -q -m \"Add plan model $(basename $PWD)\"; }'''\n"

// checkSlotRun is a server with one check slot and the tasks #41 and #43. The check of a task appends a line to log and
// waits for the file goFile.
type checkSlotRun struct {
	server  *testserver.Server
	fake    *testkit.FakeGitHub
	dataDir string
	log     string
	goFile  string
}

// startCheckSlotRun starts the tasks #41 and #43 with the Implementer script implementer.
func startCheckSlotRun(t *testing.T, implementer string) checkSlotRun {
	t.Helper()
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := connectTask(t, fake, leadStartsTwo, implementer, func(cfg *config.Config) { cfg.MaxChecks = 1 })
	run := checkSlotRun{server: server, fake: fake, dataDir: dataDir, log: filepath.Join(dataDir, "checks.log"), goFile: filepath.Join(dataDir, "go")}
	fake.SetCheck(shop, fmt.Sprintf("echo start >> '%s'\nwhile [ ! -e '%s' ]; do sleep 0.05; done", run.log, run.goFile))
	return run
}

// waitingForCheckSlot waits for the session that waits for a check slot, and gives it.
func waitingForCheckSlot(t *testing.T, server *testserver.Server) store.Session {
	t.Helper()
	return testkit.WaitForValue(t, func() (store.Session, bool) {
		for _, session := range roleSessions(t, server, engine.ImplementerRole) {
			if session.QueueReason.String == checkSlotReason {
				return session, true
			}
		}
		return store.Session{}, false
	})
}

func (r checkSlotRun) openGate(t *testing.T) {
	t.Helper()
	if err := os.WriteFile(r.goFile, nil, 0o600); err != nil {
		t.Fatal(err)
	}
}

func (r checkSlotRun) checkStarts(t *testing.T) int {
	t.Helper()
	text, err := os.ReadFile(filepath.Clean(r.log))
	if os.IsNotExist(err) {
		return 0
	}
	if err != nil {
		t.Fatal(err)
	}
	return strings.Count(string(text), "start\n")
}

// requireDrainedWithTheCheckThatRuns lets the check that runs end, and checks that the drain ends with no start of the
// check of the session waiting.
func requireDrainedWithTheCheckThatRuns(t *testing.T, run checkSlotRun, ends <-chan string, waiting store.Session) {
	t.Helper()
	select {
	case end := <-ends:
		t.Fatalf("the drain ended with %s while a check runs", end)
	default:
	}
	run.openGate(t)
	if end := <-ends; end != "drained" {
		t.Fatalf("drain end = %s", end)
	}
	got := session(t, run.server, waiting.ID)
	if got.EndedAt.Valid || got.QueueReason.String != checkSlotReason || run.checkStarts(t) != 1 {
		t.Errorf("session = %+v, check starts = %d", got, run.checkStarts(t))
	}
}

func TestADrainThatTurnsOnWhileASessionWaitsForACheckSlotDoesNotWaitForThatSession(t *testing.T) {
	t.Parallel()
	run := startCheckSlotRun(t, commits)
	dispatchTwo(run.fake)
	waiting := waitingForCheckSlot(t, run.server)
	states := drainEvents(t, run.server)

	ends := startDrain(t, run.server)

	waitForDrain(t, states, drainState{true, 1})
	requireDrainedWithTheCheckThatRuns(t, run, ends, waiting)
}

func TestWithTheDrainOnASessionThatReachesTheCheckSlotWaitDoesNotHoldTheDrainAndTakesNoSlot(t *testing.T) {
	t.Parallel()
	gate := filepath.Join(t.TempDir(), "commit")
	run := startCheckSlotRun(t, fmt.Sprintf("[[prompts]]\nshell = '''while [ ! -e '%s' ]; do sleep 0.05; done; echo cents > plan.txt && git add plan.txt && git commit -q -m \"Add plan model $(basename $PWD)\"'''\n", gate))
	dispatchTwo(run.fake)
	testkit.WaitFor(t, func() bool {
		started := 0
		for _, session := range roleSessions(t, run.server, engine.ImplementerRole) {
			if session.AcpSessionID.Valid {
				started++
			}
		}
		return started == 2
	})
	states := drainEvents(t, run.server)
	ends := startDrain(t, run.server)
	waitForDrain(t, states, drainState{true, 2})
	if err := os.WriteFile(gate, nil, 0o600); err != nil {
		t.Fatal(err)
	}

	waiting := waitingForCheckSlot(t, run.server)

	waitForDrain(t, states, drainState{true, 1})
	requireDrainedWithTheCheckThatRuns(t, run, ends, waiting)
}

func TestACancelOfTheDrainMakesTheSessionThatWaitsForACheckSlotCountAgainAndItRunsItsCheck(t *testing.T) {
	t.Parallel()
	run := startCheckSlotRun(t, commits)
	dispatchTwo(run.fake)
	waiting := waitingForCheckSlot(t, run.server)
	states := drainEvents(t, run.server)
	startDrain(t, run.server)
	waitForDrain(t, states, drainState{true, 1})

	cancelDrain(t, run.server)

	testkit.WaitFor(t, func() bool { return run.server.Engine.Draining() == engine.DrainState{On: false, Waiting: 2} })
	if got := session(t, run.server, waiting.ID); got.QueueReason.String != checkSlotReason {
		t.Errorf("session = %+v", got)
	}
	run.openGate(t)
	for _, ended := range endedImplementers(t, run.server, 2) {
		if ended.EndReason.String != "done" {
			t.Errorf("session = %+v", ended)
		}
	}
	if starts := run.checkStarts(t); starts != 2 {
		t.Errorf("check starts = %d", starts)
	}
}

func TestAfterTheRestartTheTaskOfASessionThatWaitedForACheckSlotRunsItsCheckOnTheSameBranchWithNoNewAttempt(t *testing.T) {
	t.Parallel()
	run := startCheckSlotRun(t, "[[prompts]]\n"+commitCentsOnce)
	dispatchTwo(run.fake)
	waiting := waitingForCheckSlot(t, run.server)
	worktree := runner.TaskDir(run.dataDir, shop, waiting.Issue.Int64)
	states := drainEvents(t, run.server)
	ends := startDrain(t, run.server)
	waitForDrain(t, states, drainState{true, 1})
	requireDrainedWithTheCheckThatRuns(t, run, ends, waiting)
	before := slotTaskOf(t, run.server, waiting.Issue.Int64)
	head := gitHead(t, worktree)
	run.server.Stop()

	second := testserver.Start(t, run.dataDir, run.fake.URL)

	rows := testkit.WaitForValue(t, func() ([]stepRow, bool) {
		var found []stepRow
		for _, row := range stepRows(t, second, "check") {
			if row.Issue == nullInt(waiting.Issue.Int64) {
				found = append(found, row)
			}
		}
		return found, len(found) == 1
	})
	after := slotTaskOf(t, second, waiting.Issue.Int64)
	if rows[0].Result.String != "pass" || rows[0].Attempt != nullInt(1) || rows[0].Session == nullInt(waiting.ID) {
		t.Errorf("check rows = %+v, session before = %d", rows, waiting.ID)
	}
	if after != before || after.branch == "" || after.fixRounds != 0 || after.restarts != 0 || after.recoveries != 0 {
		t.Errorf("task = %+v, want %+v", after, before)
	}
	if got := gitHead(t, worktree); got != head {
		t.Errorf("head = %s, want %s", got, head)
	}
	if starts := run.checkStarts(t); starts != 2 {
		t.Errorf("check starts = %d", starts)
	}
}

type slotTask struct {
	branch                          string
	fixRounds, restarts, recoveries int64
}

func slotTaskOf(t *testing.T, server *testserver.Server, issue int64) slotTask {
	t.Helper()
	var row slotTask
	err := server.DB.QueryRow("SELECT coalesce(branch, ''), fix_rounds, worker_restarts, recoveries FROM tasks WHERE repository = ? AND issue = ? AND state <> 'ended'", shop, issue).
		Scan(&row.branch, &row.fixRounds, &row.restarts, &row.recoveries)
	if err != nil {
		t.Fatal(err)
	}
	return row
}

func gitHead(t *testing.T, worktree string) string {
	t.Helper()
	out, err := exec.CommandContext(t.Context(), "git", "-C", worktree, "rev-parse", "HEAD").Output()
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(string(out))
}
