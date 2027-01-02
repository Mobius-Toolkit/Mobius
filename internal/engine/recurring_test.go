package engine_test

import (
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

// friday is a Friday at 09:00 local time.
var friday = time.Date(2026, 11, 13, 9, 0, 0, 0, time.Local)

const (
	hourly     = "0 * * * *"
	planCheck  = "Check the plans."
	holdThenOk = "[[prompts]]\n" + holdEvent + "\n[[prompts]]\nreply = [\"Noted.\"]\n[[prompts]]\nreply = [\"Noted.\"]\n[[prompts]]\nreply = [\"Noted.\"]\n"
)

// directoryText is the end of the text of each run event of the recurring task id.
func directoryText(dataDir string, id int64) string {
	return "\n\nDirectory of the recurring task: " + filepath.Join(dataDir, "recurring", itoa(id)) + `

Rules for each agent of the run:
1. Read NOTES.md in the directory, and use the scripts that exist.
2. When a step repeats from run to run, write a script for it in the directory.
3. Fix a script that failed, and keep NOTES.md true: what each script does, how to run it, and what the last run found.
4. Put no secret into the directory.`
}

func setNow(server *testserver.Server, t time.Time) {
	server.Engine.SetClock(func() time.Time { return t })
}

type recurringEvent struct {
	ID        int64
	Payload   string
	Delivered bool
}

func recurringEvents(t *testing.T, server *testserver.Server) []recurringEvent {
	t.Helper()
	return query(t, server, func(rows *sql.Rows, event *recurringEvent) error {
		return rows.Scan(&event.ID, &event.Payload, &event.Delivered)
	}, "SELECT id, payload, delivered_at IS NOT NULL FROM lead_events WHERE kind = 'recurring' ORDER BY id")
}

func recurringTasks(t *testing.T, server *testserver.Server) []engine.RecurringTask {
	t.Helper()
	tasks, err := server.Engine.RecurringTasks(t.Context(), shop, 12)
	if err != nil {
		t.Fatal(err)
	}
	return tasks
}

func addRecurringTask(t *testing.T, server *testserver.Server, expression, text string) engine.RecurringTask {
	t.Helper()
	return addRecurringTaskIn(t, server, expression, text, 0)
}

func addRecurringTaskIn(t *testing.T, server *testserver.Server, expression, text string, project int64) engine.RecurringTask {
	t.Helper()
	task, err := server.Engine.AddRecurringTask(t.Context(), shop, 12, expression, text, project)
	if err != nil {
		t.Fatal(err)
	}
	return task
}

func waitForRuns(t *testing.T, server *testserver.Server, runs int) engine.RecurringTask {
	t.Helper()
	return testkit.WaitForValue(t, func() (engine.RecurringTask, bool) {
		tasks := recurringTasks(t, server)
		return tasks[0], len(tasks[0].Runs) == runs
	})
}

func TestTheCloseOfAWorkstreamDeletesItsRecurringTasks(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, "")
	setNow(server, friday)
	addRecurringTask(t, server, hourly, planCheck)
	setNow(server, friday.Add(time.Hour))
	waitForRuns(t, server, 1)

	fake.CloseIssue(shop, 12)

	testkit.WaitFor(t, func() bool { return len(recurringTasks(t, server)) == 0 })
	var stored int
	if err := server.DB.QueryRow("SELECT count(*) FROM recurring_task_runs").Scan(&stored); err != nil || stored != 0 {
		t.Errorf("stored runs = %d, %v", stored, err)
	}
	before := len(recurringEvents(t, server))
	setNow(server, friday.Add(3*time.Hour))
	waitForPolls(t, fake)
	if got := len(recurringEvents(t, server)); got != before {
		t.Errorf("events after the close = %d, want %d", got, before)
	}
}

func TestTheRemovalOfTheWorkstreamLabelDeletesItsRecurringTasks(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, "")
	setNow(server, friday)
	addRecurringTask(t, server, hourly, planCheck)
	setNow(server, friday.Add(time.Hour))
	waitForRuns(t, server, 1)

	fake.RemoveLabel(shop, 12, "mobius:workstream", "owner")

	testkit.WaitFor(t, func() bool { return len(recurringTasks(t, server)) == 0 })
	var stored int
	if err := server.DB.QueryRow("SELECT count(*) FROM recurring_task_runs").Scan(&stored); err != nil || stored != 0 {
		t.Errorf("stored runs = %d, %v", stored, err)
	}
	before := len(recurringEvents(t, server))
	setNow(server, friday.Add(3*time.Hour))
	waitForPolls(t, fake)
	if got := len(recurringEvents(t, server)); got != before {
		t.Errorf("events after the removal = %d, want %d", got, before)
	}
}

func TestARecurringTaskOfAWorkstreamThatLeftTheLocalCopyGivesNoEvent(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, "")
	setNow(server, friday)
	addRecurringTask(t, server, hourly, planCheck)
	copied := func() int {
		var count int
		if err := server.DB.QueryRow("SELECT count(*) FROM workstreams WHERE repository = ? AND state = 'open'", shop).Scan(&count); err != nil {
			t.Fatal(err)
		}
		return count
	}
	testkit.WaitFor(t, func() bool { return copied() == 1 })

	fake.RemoveRepository(shop)

	testkit.WaitFor(t, func() bool { return copied() == 0 })
	setNow(server, friday.Add(time.Hour))
	server.Engine.RunRecurringTasks(t.Context())
	if got := recurringEvents(t, server); len(got) != 0 {
		t.Errorf("events = %d, want 0", len(got))
	}
	var runs int
	if err := server.DB.QueryRow("SELECT count(*) FROM recurring_task_runs").Scan(&runs); err != nil || runs != 0 {
		t.Errorf("stored runs = %d, %v", runs, err)
	}
}

func makeRecurringDirs(t *testing.T, server *testserver.Server, dataDir string, workstream int64, tasks ...engine.RecurringTask) {
	t.Helper()
	for _, task := range tasks {
		if _, _, err := server.Engine.OwnerRunRecurringTask(t.Context(), shop, workstream, task.ID); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dataDir, "recurring", itoa(task.ID), "NOTES.md"), []byte("notes\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func requireDirectory(t *testing.T, dataDir string, task engine.RecurringTask, want bool) {
	t.Helper()
	_, err := os.Stat(filepath.Join(dataDir, "recurring", itoa(task.ID)))
	if want && err != nil || !want && !errors.Is(err, os.ErrNotExist) {
		t.Errorf("directory of task %d (want %v): %v", task.ID, want, err)
	}
}

func TestACloseOrARemovalOfAWorkstreamDeletesTheDirectoriesOfItsRecurringTasks(t *testing.T) {
	t.Parallel()
	for name, end := range map[string]func(*testkit.FakeGitHub){
		"a close":   func(fake *testkit.FakeGitHub) { fake.CloseIssue(shop, 12) },
		"a removal": func(fake *testkit.FakeGitHub) { fake.RemoveLabel(shop, 12, "mobius:workstream", "owner") },
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			fake := testkit.NewFakeGitHub(t)
			fake.AddIssue(shop, 13, "Other Workstream")
			fake.AddLabel(shop, 13, "mobius:workstream", "owner")
			server, dataDir := connect(t, fake, "")
			first := addRecurringTask(t, server, hourly, planCheck)
			second := addRecurringTask(t, server, hourly, "Check the prices.")
			other, err := server.Engine.AddRecurringTask(t.Context(), shop, 13, hourly, "Check the stock.", 0)
			if err != nil {
				t.Fatal(err)
			}
			makeRecurringDirs(t, server, dataDir, 12, first, second)
			makeRecurringDirs(t, server, dataDir, 13, other)

			end(fake)

			testkit.WaitFor(t, func() bool {
				_, err := os.Stat(filepath.Join(dataDir, "recurring", itoa(second.ID)))
				return errors.Is(err, os.ErrNotExist)
			})
			requireDirectory(t, dataDir, first, false)
			requireDirectory(t, dataDir, other, true)
		})
	}
}
