package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/pressly/goose/v3"
)

func migrationVersions(t *testing.T) []int64 {
	t.Helper()
	ms, err := goMigrations()
	if err != nil {
		t.Fatal(err)
	}
	versions := []int64{0}
	for _, m := range ms {
		versions = append(versions, m.Version)
	}
	return versions
}

func gooseVersions(t *testing.T, db *sql.DB) []int64 {
	t.Helper()
	rows, err := db.Query("SELECT version_id FROM goose_db_version WHERE is_applied ORDER BY id")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var versions []int64
	for rows.Next() {
		var v int64
		if err := rows.Scan(&v); err != nil {
			t.Fatal(err)
		}
		versions = append(versions, v)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return versions
}

func TestOpenAppliesAMissingOlderMigration(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	for _, statement := range []string{
		"DROP TABLE check_timeouts",
		"DELETE FROM goose_db_version WHERE version_id = 20261201000000",
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err = Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	got := gooseVersions(t, db)
	if last := got[len(got)-1]; last != 20261201000000 {
		t.Errorf("last applied version = %d, want 20261201000000", last)
	}
	if _, err := db.Exec("SELECT 1 FROM check_timeouts"); err != nil {
		t.Error(err)
	}
}

func TestOpenNewDatabase(t *testing.T) {
	db, err := Open(t.Context(), filepath.Join(t.TempDir(), "mobius.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	if got, want := gooseVersions(t, db), migrationVersions(t); !slices.Equal(got, want) {
		t.Errorf("goose versions = %v, want %v", got, want)
	}
}

// sqlxDatabase makes a database like the Rust version: all migrations but the
// last one, recorded in _sqlx_migrations.
func sqlxDatabase(t *testing.T, path string) {
	t.Helper()
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	_, err = db.Exec(`CREATE TABLE _sqlx_migrations (
		version BIGINT PRIMARY KEY,
		description TEXT NOT NULL,
		installed_on TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
		success BOOLEAN NOT NULL,
		checksum BLOB NOT NULL,
		execution_time BIGINT NOT NULL
	)`)
	if err != nil {
		t.Fatal(err)
	}
	names, err := fs.Glob(migrations, "migrations/*.sql")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range names[:len(names)-1] {
		query, err := migrations.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(string(query)); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		version, err := goose.NumericComponent(name)
		if err != nil {
			t.Fatal(err)
		}
		_, err = db.Exec(`INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time)
			VALUES (?, ?, 1, x'00', 0)`, version, name)
		if err != nil {
			t.Fatal(err)
		}
	}
	_, err = db.Exec(`INSERT INTO tasks (repository, issue, workstream, state, dispatched_at)
		VALUES ('o/r', 2, 1, 'working', '2026-10-01T10:00:00Z')`)
	if err != nil {
		t.Fatal(err)
	}
}

func TestOpenAdoptsSqlxVersions(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	sqlxDatabase(t, path)

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	if got, want := gooseVersions(t, db), migrationVersions(t); !slices.Equal(got, want) {
		t.Errorf("goose versions = %v, want %v", got, want)
	}
	var state string
	if err := db.QueryRow("SELECT state FROM tasks WHERE repository = 'o/r' AND issue = 2").Scan(&state); err != nil {
		t.Fatalf("read the task: %v", err)
	}
	if state != "working" {
		t.Errorf("state = %q, want %q", state, "working")
	}
	if _, err := db.Exec(`INSERT INTO tasks (repository, issue, workstream, state, dispatched_at)
		VALUES ('o/r', 3, 1, 'unknown', '2026-10-01T10:00:00Z')`); err == nil {
		t.Error("the last migration did not run: the database accepts an unknown task state")
	}
}

func TestTheTaskStateMigrationKeepsTheRowsAndRefusesAnUnknownState(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	sqlxDatabase(t, path)
	old, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	_, err = old.Exec(`INSERT INTO tasks (repository, issue, workstream, state, dispatched_at, branch, queued_at, fix_rounds,
			pull_request, judged_at, worker_restarts, worker, worker_input, review_rounds, review_comment, check_head)
		VALUES ('o/r', 5, 4, 'reviewed', '2026-10-01T11:00:00Z', 'mobius/5', '2026-10-01T11:01:00Z', 2,
			9, '2026-10-01T11:02:00Z', 1, 'judge', 'needs_human', 3, 77, 'abc')`)
	if err != nil {
		t.Fatal(err)
	}
	if err := old.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	tasks, err := New(db).ListLiveTasks(t.Context(), "o/r")
	if err != nil {
		t.Fatal(err)
	}
	if len(tasks) != 2 {
		t.Fatalf("got %d tasks, want 2", len(tasks))
	}
	want := Task{
		ID:             tasks[1].ID,
		Repository:     "o/r",
		Issue:          5,
		Workstream:     4,
		State:          "reviewed",
		DispatchedAt:   "2026-10-01T11:00:00Z",
		Branch:         sql.NullString{String: "mobius/5", Valid: true},
		QueuedAt:       sql.NullString{String: "2026-10-01T11:01:00Z", Valid: true},
		FixRounds:      2,
		PullRequest:    sql.NullInt64{Int64: 9, Valid: true},
		JudgedAt:       sql.NullString{String: "2026-10-01T11:02:00Z", Valid: true},
		WorkerRestarts: 1,
		Worker:         sql.NullString{String: "judge", Valid: true},
		WorkerInput:    sql.NullString{String: "needs_human", Valid: true},
		ReviewRounds:   3,
		ReviewComment:  sql.NullInt64{Int64: 77, Valid: true},
		CheckHead:      sql.NullString{String: "abc", Valid: true},
		StateAt:        tasks[1].StateAt,
	}
	if tasks[1] != want {
		t.Errorf("task = %+v, want %+v", tasks[1], want)
	}
	for _, state := range []string{"dispatched", "queued", "working", "reviewed", "needs_human", "ready_for_review", "stopped", "ended", "checks", "approval"} {
		if _, err := db.Exec("UPDATE tasks SET state = ? WHERE issue = 5", state); err != nil {
			t.Errorf("state %q: %v", state, err)
		}
	}
	if _, err := db.Exec("UPDATE tasks SET state = 'unknown' WHERE issue = 5"); err == nil {
		t.Error("the database accepts an unknown task state")
	}
}

// A Workstream has all tasks closed when its issue has sub-issues and each one is closed. An issue deeper in the tree does not count.
func TestListCopiedWorkstreams(t *testing.T) {
	ctx := context.Background()
	db, err := Open(ctx, filepath.Join(t.TempDir(), "mobius.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	_, err = db.Exec(`
		INSERT INTO workstreams (repository, number, title, body, autopilot, state) VALUES
			('o/a', 1, 'No task', '', 0, 'open'),
			('o/a', 2, 'Open task', 'Brief', 1, 'open'),
			('o/a', 3, 'Closed tasks', '', 0, 'open'),
			('o/a', 4, 'Task of the same number in another repository', '', 0, 'open'),
			('o/a', 5, 'Closed Workstream', '', 0, 'closed'),
			('o/b', 1, 'Other repository', '', 0, 'open');
		INSERT INTO issues (id, repository, number, title, body, state, author, workstream, parent) VALUES
			(1, 'o/a', 20, 'Task', '', 'closed', 'owner', 2, NULL),
			(2, 'o/a', 21, 'Task', '', 'open', 'owner', 2, NULL),
			(3, 'o/a', 30, 'Task', '', 'closed', 'owner', 3, NULL),
			(4, 'o/a', 31, 'Nested task', '', 'open', 'owner', 3, 3),
			(5, 'o/b', 4, 'Issue of another repository', '', 'open', 'owner', 4, NULL),
			(6, 'o/a', 40, 'Child of an issue of another repository', '', 'closed', 'owner', 4, 5);
	`)
	if err != nil {
		t.Fatal(err)
	}

	got, err := New(db).ListCopiedWorkstreams(ctx)
	if err != nil {
		t.Fatal(err)
	}
	want := []ListCopiedWorkstreamsRow{
		{Repository: "o/a", Number: 4, Title: "Task of the same number in another repository"},
		{Repository: "o/a", Number: 3, Title: "Closed tasks", AllTasksClosed: true},
		{Repository: "o/a", Number: 2, Title: "Open task", Body: "Brief", Autopilot: true},
		{Repository: "o/a", Number: 1, Title: "No task"},
		{Repository: "o/b", Number: 1, Title: "Other repository"},
	}
	if !slices.Equal(got, want) {
		t.Errorf("workstreams = %+v, want %+v", got, want)
	}
}

func TestACuratorThatIsOpenOrEndedDoneFailedOrHungResetsTheCountOfEndedSessions(t *testing.T) {
	ctx := context.Background()
	db, err := Open(ctx, filepath.Join(t.TempDir(), "mobius.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	_, err = db.Exec(`
		INSERT INTO sessions (role, harness, model, repository, workstream, started_at, ended_at, end_reason) VALUES
			('lead', 'h', 'm', 'o/a', 1, '2026-10-01T00:00:00Z', '2026-10-01T01:00:00Z', 'done'),
			('lead', 'h', 'm', 'o/a', 1, '2026-10-01T00:00:00Z', '2026-10-01T02:00:00Z', 'done'),
			('curator', 'h', 'm', 'o/a', 0, '2026-10-02T00:00:00Z', '2026-10-02T01:00:00Z', 'declined'),
			('curator', 'h', 'm', 'o/a', 0, '2026-10-02T02:00:00Z', '2026-10-02T03:00:00Z', 'stopped'),
			('curator', 'h', 'm', 'o/a', 0, '2026-10-02T04:00:00Z', '2026-10-02T05:00:00Z', 'restart');
	`)
	if err != nil {
		t.Fatal(err)
	}
	count := func() int64 {
		t.Helper()
		n, err := New(db).CountSessionsEndedSinceCurator(ctx, "o/a")
		if err != nil {
			t.Fatal(err)
		}
		return n
	}
	if n := count(); n != 2 {
		t.Fatalf("count after Curators that did no work = %d, want 2", n)
	}

	for i, reason := range []string{"failed", "hung", "done"} {
		_, err = db.Exec(`INSERT INTO sessions (role, harness, model, repository, workstream, started_at, ended_at, end_reason) VALUES
			('lead', 'h', 'm', 'o/a', 1, ?, ?, 'done'),
			('curator', 'h', 'm', 'o/a', 0, ?, ?, ?)`,
			fmt.Sprintf("2026-10-%02dT00:00:00Z", 3+i), fmt.Sprintf("2026-10-%02dT01:00:00Z", 3+i),
			fmt.Sprintf("2026-10-%02dT02:00:00Z", 3+i), fmt.Sprintf("2026-10-%02dT03:00:00Z", 3+i), reason)
		if err != nil {
			t.Fatal(err)
		}
		if n := count(); n != 0 {
			t.Errorf("count after a Curator that ended %s = %d, want 0", reason, n)
		}
	}

	_, err = db.Exec(`INSERT INTO sessions (role, harness, model, repository, workstream, started_at, ended_at, end_reason) VALUES
		('lead', 'h', 'm', 'o/a', 1, '2026-10-06T00:00:00Z', '2026-10-06T01:00:00Z', 'done')`)
	if err != nil {
		t.Fatal(err)
	}
	if n := count(); n != 1 {
		t.Fatalf("count after a Lead session = %d, want 1", n)
	}
	_, err = db.Exec(`INSERT INTO sessions (role, harness, model, repository, workstream, started_at) VALUES
		('curator', 'h', 'm', 'o/a', 0, '2026-10-07T00:00:00Z')`)
	if err != nil {
		t.Fatal(err)
	}
	if n := count(); n != 0 {
		t.Errorf("count with an open Curator = %d, want 0", n)
	}
}

func TestOnlyACuratorThatEndedDoneGivesTheStartOfTheLastRun(t *testing.T) {
	ctx := context.Background()
	db, err := Open(ctx, filepath.Join(t.TempDir(), "mobius.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	queries := New(db)
	if _, err := queries.GetLastDoneCuratorStart(ctx, "o/a"); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("error with no Curator = %v", err)
	}
	_, err = db.Exec(`
		INSERT INTO sessions (role, harness, model, repository, workstream, started_at, ended_at, end_reason) VALUES
			('curator', 'h', 'm', 'o/a', 0, '2026-10-01T00:00:00Z', '2026-10-01T01:00:00Z', 'done'),
			('curator', 'h', 'm', 'o/a', 0, '2026-10-02T00:00:00Z', '2026-10-02T01:00:00Z', 'failed'),
			('curator', 'h', 'm', 'o/a', 0, '2026-10-03T00:00:00Z', '2026-10-03T01:00:00Z', 'hung'),
			('curator', 'h', 'm', 'o/a', 0, '2026-10-04T00:00:00Z', NULL, NULL),
			('curator', 'h', 'm', 'o/b', 0, '2026-10-05T00:00:00Z', '2026-10-05T01:00:00Z', 'done');
	`)
	if err != nil {
		t.Fatal(err)
	}
	started, err := queries.GetLastDoneCuratorStart(ctx, "o/a")
	if err != nil || started != "2026-10-01T00:00:00Z" {
		t.Errorf("start = %q, %v", started, err)
	}
}

func TestAWriteWaitsForTheWriteOfAnotherConnection(t *testing.T) {
	db, err := Open(t.Context(), filepath.Join(t.TempDir(), "mobius.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	tx, err := db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec("INSERT INTO sync_cursors (repository, endpoint) VALUES ('owner/shop', 'issues')"); err != nil {
		t.Fatal(err)
	}
	written := make(chan error)
	go func() {
		_, err := db.Exec("INSERT INTO sync_cursors (repository, endpoint) VALUES ('owner/shop', 'pulls')")
		written <- err
	}()

	time.Sleep(100 * time.Millisecond)
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}

	if err := <-written; err != nil {
		t.Errorf("write = %v", err)
	}
}

func TestATransactionThatReadsAndThenWritesWaitsForTheWriteLockAtItsStart(t *testing.T) {
	db, err := Open(t.Context(), filepath.Join(t.TempDir(), "mobius.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	readThenWrite := func(tx *sql.Tx, endpoint string) error {
		var n int
		if err := tx.QueryRow("SELECT count(*) FROM sync_cursors").Scan(&n); err != nil {
			return err
		}
		_, err := tx.Exec("INSERT INTO sync_cursors (repository, endpoint) VALUES ('owner/shop', ?)", endpoint)
		return err
	}
	txA, err := db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	var n int
	if err := txA.QueryRow("SELECT count(*) FROM sync_cursors").Scan(&n); err != nil {
		t.Fatal(err)
	}
	doneB := make(chan error, 1)
	go func() {
		txB, err := db.BeginTx(t.Context(), nil)
		if err != nil {
			doneB <- err
			return
		}
		if err := readThenWrite(txB, "pulls"); err != nil {
			_ = txB.Rollback()
			doneB <- err
			return
		}
		doneB <- txB.Commit()
	}()

	// With a deferred transaction, B finishes in this time and the write of A fails.
	var errB error
	finishedB := false
	select {
	case errB = <-doneB:
		finishedB = true
	case <-time.After(100 * time.Millisecond):
	}
	if _, err := txA.Exec("INSERT INTO sync_cursors (repository, endpoint) VALUES ('owner/shop', 'issues')"); err != nil {
		t.Fatalf("write of transaction A = %v", err)
	}
	if err := txA.Commit(); err != nil {
		t.Fatal(err)
	}
	if !finishedB {
		errB = <-doneB
	}
	if errB != nil {
		t.Errorf("transaction B = %v", errB)
	}
}

func openBefore(t *testing.T, path string, version int64) *sql.DB {
	t.Helper()
	ms, err := goMigrations()
	if err != nil {
		t.Fatal(err)
	}
	var previous int64
	for _, m := range ms {
		if m.Version < version {
			previous = max(previous, m.Version)
		}
	}
	db, err := sql.Open("sqlite", "file:"+path+"?_pragma=foreign_keys(1)&_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_txlock=immediate")
	if err != nil {
		t.Fatal(err)
	}
	provider, err := goose.NewProvider(goose.DialectSQLite3, db, nil,
		goose.WithGoMigrations(ms...), goose.WithDisableGlobalRegistry(true), goose.WithAllowOutofOrder(true))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(t.Context(), previous); err != nil {
		t.Fatal(err)
	}
	return db
}

func TestTheTranscriptMigrationRemovesTheDuplicatesAndAddsTheIndex(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20261027000000)
	output := strings.Repeat("x", 100_000)
	commands := strings.Repeat(`{"name":"skill"},`, 5000) + `{"name":"last"}`
	updates := map[string]string{
		"tool_call_update": `{"sessionId":"s","update":{"sessionUpdate":"tool_call_update","toolCallId":"t","rawOutput":"` + output + `",` +
			`"content":[{"type":"content","content":{"type":"text","text":"` + output + `"}}],` +
			`"_meta":{"claudeCode":{"toolName":"Bash","toolResponse":{"stdout":"` + output + `"}}}}}`,
		"available_commands_update": `{"sessionId":"s","update":{"sessionUpdate":"available_commands_update","availableCommands":[` + commands + `]}}`,
		"tool_call":                 `{"sessionId":"s","update":{"sessionUpdate":"tool_call","toolCallId":"t","rawOutput":"keep"}}`,
	}
	if _, err := db.Exec("INSERT INTO sessions (id, role, harness, model, repository, workstream, started_at) VALUES (1, 'lead', 'h', 'm', 'o/a', 1, '2026-10-01T00:00:00Z')"); err != nil {
		t.Fatal(err)
	}
	for _, update := range updates {
		for range 20 {
			if _, err := db.Exec("INSERT INTO transcript (session, time, kind, json) VALUES (1, '2026-10-01T10:00:00Z', 'update', ?)", update); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	before := fileSize(t, path)

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	if after := fileSize(t, path); after*2 > before {
		t.Errorf("the file has %d bytes after the migration and %d bytes before", after, before)
	}
	count := func(where string) int {
		var n int
		if err := db.QueryRow("SELECT count(*) FROM transcript WHERE " + where).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if n := count("json_extract(json, '$.update.sessionUpdate') = 'tool_call_update'"); n != 20 {
		t.Errorf("%d tool_call_update rows, want 20", n)
	}
	if n := count("json_extract(json, '$.update.sessionUpdate') = 'available_commands_update'"); n != 20 {
		t.Errorf("%d available_commands_update rows, want 20", n)
	}
	for _, where := range []string{
		"json_type(json, '$.update.rawOutput') IS NOT NULL AND json_extract(json, '$.update.sessionUpdate') = 'tool_call_update'",
		"json_type(json, '$.update._meta.claudeCode.toolResponse') IS NOT NULL",
		"json_type(json, '$.update.availableCommands') IS NOT NULL",
	} {
		if n := count(where); n != 0 {
			t.Errorf("%d rows keep a removed field: %s", n, where)
		}
	}
	if n := count("json_array_length(json, '$.update.content') = 1"); n != 20 {
		t.Errorf("%d rows keep the content, want 20", n)
	}
	if n := count("json_extract(json, '$.update.rawOutput') = 'keep'"); n != 20 {
		t.Errorf("%d tool_call rows keep rawOutput, want 20", n)
	}
	var plan string
	if err := db.QueryRow("EXPLAIN QUERY PLAN SELECT * FROM transcript WHERE session = 1 ORDER BY id").Scan(new(int), new(int), new(int), &plan); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(plan, "USING INDEX transcript_session") && !strings.Contains(plan, "USING COVERING INDEX transcript_session") {
		t.Errorf("plan = %q", plan)
	}
}

func TestTheInboxMigrationsDismissTheOpenItemsAndKeepThePause(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20261029100000)
	for _, statement := range []string{
		`INSERT INTO inbox_items (id, kind, organization, repository, workstream, issue, text, link, time) VALUES
			(1, 'usage limit', 'owner', '', 0, 0, 'devin reached a usage limit.', '', '2026-10-04T10:00:00Z'),
			(2, 'question', 'owner', 'owner/shop', 12, 41, 'Why?', '', '2026-10-04T10:00:00Z')`,
		"INSERT INTO harness_pauses (harness, paused_until, inbox_item) VALUES ('devin', '2099-01-01T00:00:00Z', 1)",
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	var open []int64
	rows, err := db.Query("SELECT id FROM inbox_items WHERE dismissed_at IS NULL")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		open = append(open, id)
	}
	if len(open) != 0 {
		t.Errorf("open items = %v, want none", open)
	}
	var until string
	if err := db.QueryRow("SELECT paused_until FROM harness_pauses WHERE harness = 'devin'").Scan(&until); err != nil || until != "2099-01-01T00:00:00Z" {
		t.Errorf("pause = %q: %v", until, err)
	}
}

func TestTheTasksTableAcceptsTheAskedStatesAndKeepsTheStateTrigger(t *testing.T) {
	db, err := Open(t.Context(), filepath.Join(t.TempDir(), "mobius.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	for _, statement := range []string{
		"INSERT INTO tasks (repository, workstream_repository, issue, workstream, state, dispatched_at, state_at) VALUES ('owner/shop', 'owner/shop', 41, 12, 'asked', '2026-10-04T10:00:00Z', '2026-10-04T10:00:00Z')",
		"UPDATE tasks SET state = 'answered', state_at = '2026-10-04T11:00:00Z'",
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}

	var state string
	if err := db.QueryRow("SELECT state FROM task_states WHERE task = 1").Scan(&state); err != nil || state != "asked" {
		t.Errorf("state = %q: %v", state, err)
	}
}

func TestTheOperatorMigrationKeepsTheRoleSettingsAndAcceptsTheOperator(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20270302000000)
	if _, err := db.Exec(`INSERT INTO role_settings (role, harness, model, effort, max, context, updated_at)
		VALUES ('lead', 'claude-code', 'opus', 'high', 3, 200000, '2027-02-01T10:00:00Z')`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO role_settings (role, updated_at) VALUES ('operator', '2027-02-01T10:00:00Z')`); err == nil {
		t.Fatal("the old table accepts the role operator")
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	var role, harness, model, effort, updatedAt string
	var maxSessions, contextLimit int64
	err = db.QueryRowContext(t.Context(), "SELECT role, harness, model, effort, max, context, updated_at FROM role_settings").
		Scan(&role, &harness, &model, &effort, &maxSessions, &contextLimit, &updatedAt)
	if err != nil {
		t.Fatal(err)
	}
	if role != "lead" || harness != "claude-code" || model != "opus" || effort != "high" || maxSessions != 3 || contextLimit != 200000 || updatedAt != "2027-02-01T10:00:00Z" {
		t.Errorf("role_settings = %q %q %q %q %d %d %q", role, harness, model, effort, maxSessions, contextLimit, updatedAt)
	}
	if _, err := db.Exec(`INSERT INTO role_settings (role, harness, model, effort, updated_at)
		VALUES ('operator', 'claude-code', 'opus', 'medium', '2027-02-01T10:00:00Z')`); err != nil {
		t.Errorf("insert the role operator: %v", err)
	}
	if _, err := db.Exec(`INSERT INTO role_settings (role, updated_at) VALUES ('unknown', '2027-02-01T10:00:00Z')`); err == nil {
		t.Error("the table accepts an unknown role")
	}
}

func TestTheOperatorBindingMigrationKeepsTheIssueBindingsAndAcceptsTheOperator(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20270306000000)
	for _, role := range []string{"implementer", "lead"} {
		if _, err := db.Exec(`INSERT INTO issue_bindings (repository, issue, role, harness, model, effort, updated_at)
			VALUES ('Owner/Shop', 12, ?, 'claude-code', 'opus', 'high', '2027-03-01T10:00:00Z')`, role); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Exec(`INSERT INTO issue_bindings (repository, issue, role, harness, model, effort, updated_at)
		VALUES ('owner/shop', 12, 'operator', 'claude-code', 'opus', 'high', '2027-03-01T10:00:00Z')`); err == nil {
		t.Fatal("the old table accepts the role operator")
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	queries := New(db)
	rows, err := queries.ListIssueBindings(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	want := []IssueBinding{
		{Repository: "Owner/Shop", Issue: 12, Role: "implementer", Harness: "claude-code", Model: "opus", Effort: "high", UpdatedAt: "2027-03-01T10:00:00Z"},
		{Repository: "Owner/Shop", Issue: 12, Role: "lead", Harness: "claude-code", Model: "opus", Effort: "high", UpdatedAt: "2027-03-01T10:00:00Z"},
	}
	if !slices.Equal(rows, want) {
		t.Errorf("issue_bindings = %+v, want %+v", rows, want)
	}
	err = queries.UpsertIssueBinding(t.Context(), UpsertIssueBindingParams{
		Repository: "owner/shop", Issue: 12, Role: "operator", Harness: "claude-code", Model: "sonnet", Effort: "low", UpdatedAt: "2027-03-02T10:00:00Z",
	})
	if err != nil {
		t.Errorf("insert the role operator: %v", err)
	}
	if _, err := db.Exec(`INSERT INTO issue_bindings (repository, issue, role, harness, model, effort, updated_at)
		VALUES ('owner/shop', 12, 'unknown', 'claude-code', 'opus', 'high', '2027-03-01T10:00:00Z')`); err == nil {
		t.Error("the table accepts an unknown role")
	}
	if _, err := queries.GetIssueBinding(t.Context(), GetIssueBindingParams{Repository: "OWNER/SHOP", Issue: 12, Role: "operator"}); err != nil {
		t.Errorf("read the operator row by a repository name in another case: %v", err)
	}
}

func TestTheWorkstreamsMigrationCopiesTheSettings(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20270318000000)
	if _, err := db.Exec(`INSERT INTO copied_workstreams (repository, number, title, body, autopilot, auto_merge, evergreen, maintenance, skills, created_at) VALUES
		('o/a', 1, 'Plans', 'Brief', 1, 1, 0, 0, 0, '2027-03-01T10:00:00Z'),
		('o/a', 2, 'Upkeep', '', 0, 0, 1, 1, 0, '2027-03-01T10:00:00Z'),
		('o/b', 1, 'Skills', '', 0, 1, 0, 0, 1, '2027-03-01T10:00:00Z')`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	rows, err := db.Query("SELECT repository, number, autopilot, auto_merge, evergreen, maintenance, skills FROM workstreams ORDER BY repository, number")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	type settings struct {
		Repository                                           string
		Number                                               int64
		Autopilot, AutoMerge, Evergreen, Maintenance, Skills bool
	}
	var got []settings
	for rows.Next() {
		var s settings
		if err := rows.Scan(&s.Repository, &s.Number, &s.Autopilot, &s.AutoMerge, &s.Evergreen, &s.Maintenance, &s.Skills); err != nil {
			t.Fatal(err)
		}
		got = append(got, s)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	want := []settings{
		{"o/a", 1, true, true, false, false, false},
		{"o/a", 2, false, false, true, true, false},
		{"o/b", 1, false, true, false, false, true},
	}
	if !slices.Equal(got, want) {
		t.Errorf("workstreams = %+v, want %+v", got, want)
	}
	if _, err := db.Exec("INSERT INTO workstreams (repository, number) VALUES ('o/a', 1)"); err == nil {
		t.Error("the table accepts a second row for the same Workstream")
	}
}

func TestTheWorkstreamTextsMigrationCopiesTheTextsWithNoChatLinkAndClosesTheRowsWithNoCopy(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20270330000000)
	if _, err := db.Exec(`INSERT INTO copied_workstreams (repository, number, title, body, created_at) VALUES
		('o/a', 1, 'Plans', 'Brief.

Second line.

[Open the Lead chat in Mobius](https://mobius.example.com/workstreams/o/a/1)', '2027-03-01T10:00:00Z'),
		('o/a', 2, 'No link', 'Brief.  ', '2027-03-02T10:00:00Z'),
		('o/a', 3, 'Only the link', '[Open the Lead chat in Mobius](https://mobius.example.com/workstreams/o/a/3)
', '2027-03-03T10:00:00Z'),
		('o/a', 4, 'Link in the middle', '[Open the Lead chat in Mobius](https://mobius.example.com/workstreams/o/a/4)

Brief.', '2027-03-04T10:00:00Z'),
		('o/b', 1, 'No settings', '', '2027-03-05T10:00:00Z');
		INSERT INTO workstreams (repository, number, autopilot) VALUES ('o/a', 1, 1), ('o/a', 2, 0), ('o/a', 3, 0), ('o/a', 4, 0), ('o/a', 5, 1)`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	rows, err := db.Query("SELECT repository, number, title, body, state, created_at, autopilot FROM workstreams ORDER BY repository, number")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	type row struct {
		Repository string
		Number     int64
		Title      string
		Body       string
		State      string
		CreatedAt  string
		Autopilot  bool
	}
	var got []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.Repository, &r.Number, &r.Title, &r.Body, &r.State, &r.CreatedAt, &r.Autopilot); err != nil {
			t.Fatal(err)
		}
		got = append(got, r)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	want := []row{
		{"o/a", 1, "Plans", "Brief.\n\nSecond line.", "open", "2027-03-01T10:00:00Z", true},
		{"o/a", 2, "No link", "Brief.", "open", "2027-03-02T10:00:00Z", false},
		{"o/a", 3, "Only the link", "", "open", "2027-03-03T10:00:00Z", false},
		{"o/a", 4, "Link in the middle", "[Open the Lead chat in Mobius](https://mobius.example.com/workstreams/o/a/4)\n\nBrief.", "open", "2027-03-04T10:00:00Z", false},
		{"o/a", 5, "", "", "closed", "", true},
		{"o/b", 1, "No settings", "", "open", "2027-03-05T10:00:00Z", false},
	}
	if !slices.Equal(got, want) {
		t.Errorf("workstreams = %+v, want %+v", got, want)
	}
	var tables int
	if err := db.QueryRow("SELECT count(*) FROM sqlite_master WHERE name = 'copied_workstreams'").Scan(&tables); err != nil {
		t.Fatal(err)
	}
	if tables != 0 {
		t.Error("the table copied_workstreams exists")
	}
}

func TestTheSettingFieldsMigrationKeepsTheOutgoingChangesAndAcceptsTheSettingFields(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20270325000000)
	if _, err := db.Exec(`INSERT INTO outgoing_changes (integration, repository, number, field, text, status, created_at) VALUES
		('github', 'o/a', 1, 'comment', 'First', 'sent', '2027-03-01T10:00:00Z'),
		('github', 'o/a', 2, 'reply', 'Second', 'pending', '2027-03-01T10:00:01Z')`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	var kept int
	err = db.QueryRow("SELECT count(*) FROM outgoing_changes WHERE (id, field, status) IN ((1, 'comment', 'sent'), (2, 'reply', 'pending'))").Scan(&kept)
	if err != nil {
		t.Fatal(err)
	}
	if kept != 2 {
		t.Errorf("kept rows = %d", kept)
	}
	for i, field := range []string{"autopilot", "auto_merge", "evergreen", "maintenance", "skills"} {
		var id int64
		err := db.QueryRow(`INSERT INTO outgoing_changes (integration, repository, number, field, status, created_at)
			VALUES ('github', 'o/a', 3, ?, 'pending', '2027-03-01T10:00:02Z') RETURNING id`, field).Scan(&id)
		if err != nil || id != int64(3+i) {
			t.Errorf("%s: id = %d, error = %v", field, id, err)
		}
	}
	if _, err := db.Exec(`INSERT INTO outgoing_changes (integration, repository, number, field, status, created_at)
		VALUES ('github', 'o/a', 3, 'unknown', 'pending', '2027-03-01T10:00:03Z')`); err == nil {
		t.Error("the table accepts an unknown field")
	}
}

func TestTheWorkstreamFieldsMigrationKeepsTheOutgoingChangesAndAcceptsBodyAndState(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20270331000000)
	if _, err := db.Exec(`INSERT INTO outgoing_changes (integration, repository, number, field, text, status, created_at) VALUES
		('github', 'o/a', 1, 'comment', 'First', 'sent', '2027-03-01T10:00:00Z'),
		('github', 'o/a', 2, 'autopilot', 'on', 'pending', '2027-03-01T10:00:01Z')`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	var kept int
	err = db.QueryRow("SELECT count(*) FROM outgoing_changes WHERE (id, field, status) IN ((1, 'comment', 'sent'), (2, 'autopilot', 'pending'))").Scan(&kept)
	if err != nil {
		t.Fatal(err)
	}
	if kept != 2 {
		t.Errorf("kept rows = %d", kept)
	}
	for i, field := range []string{"body", "state"} {
		var id int64
		err := db.QueryRow(`INSERT INTO outgoing_changes (integration, repository, number, field, text, status, created_at)
			VALUES ('github', 'o/a', 3, ?, 'text', 'pending', '2027-03-01T10:00:02Z') RETURNING id`, field).Scan(&id)
		if err != nil || id != int64(3+i) {
			t.Errorf("%s: id = %d, error = %v", field, id, err)
		}
	}
	if _, err := db.Exec(`INSERT INTO outgoing_changes (integration, repository, number, field, status, created_at)
		VALUES ('github', 'o/a', 3, 'unknown', 'pending', '2027-03-01T10:00:03Z')`); err == nil {
		t.Error("the table accepts an unknown field")
	}
	if _, err := db.Exec(`INSERT INTO workstreams (repository, number, title, body, state, created_at)
		VALUES ('o/a', 12, 'Work', 'Body', 'open', '2027-03-01T10:00:00Z')`); err != nil {
		t.Fatal(err)
	}
	var closePending int
	if err := db.QueryRow("SELECT close_pending FROM workstreams WHERE repository = 'o/a' AND number = 12").Scan(&closePending); err != nil || closePending != 0 {
		t.Errorf("close_pending = %d, %v", closePending, err)
	}
}

func TestTheWorkstreamChangesMigrationKeepsTheRowsAndAcceptsTheWorkstreamFields(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20270401000000)
	for _, statement := range []string{
		`INSERT INTO outgoing_changes (integration, repository, number, field, text, status, created_at)
			VALUES ('github', 'o/a', 1, 'body', 'First', 'sent', '2027-03-01T10:00:00Z')`,
		`INSERT INTO incoming_changes (id, integration, external_id, repository, number, field, change, actor, status, created_at)
			VALUES (7, 'github', '70', 'o/a', 1, 'autopilot', 'labeled', 'owner', 'pending', '2027-03-01T10:00:00Z')`,
		`INSERT INTO own_writes (id, integration, repository, number, field, metadata, created_at)
			VALUES (8, 'github', 'o/a', 1, 'skills', '{}', '2027-03-01T10:00:00Z')`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	var kept int
	err = db.QueryRow(`SELECT (SELECT count(*) FROM outgoing_changes WHERE id = 1 AND field = 'body')
		+ (SELECT count(*) FROM incoming_changes WHERE id = 7 AND external_id = '70' AND status = 'pending')
		+ (SELECT count(*) FROM own_writes WHERE id = 8 AND field = 'skills')`).Scan(&kept)
	if err != nil || kept != 3 {
		t.Errorf("kept rows = %d, %v", kept, err)
	}
	var id int64
	err = db.QueryRow(`INSERT INTO outgoing_changes (integration, repository, number, field, status, created_at)
		VALUES ('github', 'o/a', 2, 'workstream', 'pending', '2027-03-01T10:00:01Z') RETURNING id`).Scan(&id)
	if err != nil || id != 2 {
		t.Errorf("outgoing id = %d, error = %v", id, err)
	}
	for _, field := range []string{"workstream", "state", "title", "body"} {
		_, err := db.Exec(`INSERT INTO incoming_changes (integration, external_id, repository, number, field, change, actor, status, created_at)
			VALUES ('github', ?, 'o/a', 2, ?, 'edited', 'owner', 'pending', '2027-03-01T10:00:01Z')`, field, field)
		if err != nil {
			t.Errorf("incoming %s: %v", field, err)
		}
	}
	for _, field := range []string{"workstream", "state", "title"} {
		if _, err := db.Exec(`INSERT INTO own_writes (integration, repository, number, field, metadata, created_at)
			VALUES ('github', 'o/a', 2, ?, '{}', '2027-03-01T10:00:01Z')`, field); err != nil {
			t.Errorf("own write %s: %v", field, err)
		}
	}
	if _, err := db.Exec(`INSERT INTO own_writes (integration, repository, number, field, metadata, created_at)
		VALUES ('github', 'o/a', 2, 'unknown', '{}', '2027-03-01T10:00:01Z')`); err == nil {
		t.Error("own_writes accepts an unknown field")
	}
}

func TestTheCoordinatorMigrationMovesTheChatSessionsAndTheChatMessages(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20261105000000)
	for _, statement := range []string{
		`INSERT INTO sessions (id, role, harness, model, organization, repository, workstream, started_at) VALUES
			(1, 'triager', 'claude-code', 'sonnet', 'owner', '', 0, '2026-10-04T10:00:00Z'),
			(2, 'triager', 'claude-code', 'sonnet', 'owner', 'owner/shop', 0, '2026-10-04T10:00:00Z'),
			(3, 'lead', 'claude-code', 'sonnet', 'owner', 'owner/shop', 12, '2026-10-04T10:00:00Z')`,
		`INSERT INTO chat_messages (id, organization, repository, workstream, author, time, text) VALUES
			(1, 'owner', '', 0, 'Triager', '2026-10-04T10:00:00Z', 'Hello'),
			(2, 'owner', '', 0, 'Owner', '2026-10-04T10:00:00Z', 'Hi'),
			(3, 'owner', 'owner/shop', 12, 'Lead', '2026-10-04T10:00:00Z', 'Done')`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	got := func(query string) string {
		var values []string
		rows, err := db.Query(query)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var value string
			if err := rows.Scan(&value); err != nil {
				t.Fatal(err)
			}
			values = append(values, value)
		}
		return strings.Join(values, " ")
	}
	if roles := got("SELECT role FROM sessions ORDER BY id"); roles != "coordinator triager lead" {
		t.Errorf("roles = %q", roles)
	}
	if authors := got("SELECT author FROM chat_messages ORDER BY id"); authors != "Coordinator Owner Lead" {
		t.Errorf("authors = %q", authors)
	}
}

func fileSize(t *testing.T, path string) int64 {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info.Size()
}

func TestTheHotQueriesReadAnIndex(t *testing.T) {
	ctx := context.Background()
	db, err := Open(ctx, filepath.Join(t.TempDir(), "mobius.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	for _, c := range []struct {
		name  string
		query string
		args  []any
		index string
	}{
		{"ListToolCallsSince", listToolCallsSince, []any{"o/a", "2026-10-01T00:00:00Z"}, "transcript_kind"},
		{"GetLiveTask", getLiveTask, []any{"o/a", 1}, "tasks_issue"},
		{"ListReadyLeadEvents", listReadyLeadEvents, []any{"o/a", 1}, "lead_events_workstream"},
		{"CountSessionsEndedSinceCurator", countSessionsEndedSinceCurator, []any{"o/a"}, "sessions_repository_role"},
	} {
		rows, err := db.QueryContext(ctx, "EXPLAIN QUERY PLAN "+c.query, c.args...)
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		var details []string
		for rows.Next() {
			var id, parent, unused int
			var detail string
			if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
				t.Fatal(err)
			}
			details = append(details, detail)
		}
		if err := rows.Close(); err != nil {
			t.Fatal(err)
		}
		plan := strings.Join(details, "\n")
		if strings.Contains(plan, "SCAN ") {
			t.Errorf("%s plan has a SCAN:\n%s", c.name, plan)
		}
		if !strings.Contains(plan, "SEARCH") || !strings.Contains(plan, c.index) {
			t.Errorf("%s plan does not search the index %s:\n%s", c.name, c.index, plan)
		}
	}
}

func TestTheCountOfEndedSessionsSinceTheCuratorUsesTheRepositoryOfTheQuery(t *testing.T) {
	ctx := context.Background()
	db, err := Open(ctx, filepath.Join(t.TempDir(), "mobius.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	_, err = db.Exec(`
		INSERT INTO sessions (role, harness, model, repository, workstream, started_at, ended_at, end_reason) VALUES
			('lead', 'h', 'm', 'o/a', 1, '2026-10-01T00:00:00Z', '2026-10-01T01:00:00Z', 'done'),
			('lead', 'h', 'm', 'o/a', 1, '2026-10-03T00:00:00Z', '2026-10-03T01:00:00Z', 'done'),
			('lead', 'h', 'm', 'o/a', 1, '2026-10-05T00:00:00Z', '2026-10-05T01:00:00Z', 'done'),
			('curator', 'h', 'm', 'o/a', 0, '2026-10-02T00:00:00Z', '2026-10-02T01:00:00Z', 'done'),
			('lead', 'h', 'm', 'o/b', 1, '2026-10-01T00:00:00Z', '2026-10-01T01:00:00Z', 'done'),
			('lead', 'h', 'm', 'o/b', 1, '2026-10-04T00:00:00Z', '2026-10-04T01:00:00Z', 'done'),
			('lead', 'h', 'm', 'o/b', 1, '2026-10-06T00:00:00Z', '2026-10-06T01:00:00Z', 'done'),
			('lead', 'h', 'm', 'o/b', 1, '2026-10-07T00:00:00Z', '2026-10-07T01:00:00Z', 'done'),
			('curator', 'h', 'm', 'o/b', 0, '2026-10-05T00:00:00Z', '2026-10-05T01:00:00Z', 'done');
	`)
	if err != nil {
		t.Fatal(err)
	}
	for repository, want := range map[string]int64{"o/a": 2, "o/b": 2} {
		got, err := New(db).CountSessionsEndedSinceCurator(ctx, repository)
		if err != nil {
			t.Fatal(err)
		}
		if got != want {
			t.Errorf("count for %s = %d, want %d", repository, got, want)
		}
	}
}

func TestTheOldSkillUsesMigrationReadsTheSkillUsesOfTheTranscript(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	for _, statement := range []string{
		"DROP TABLE old_skill_uses",
		"DELETE FROM goose_db_version WHERE version_id = 20270117000000",
		`INSERT INTO sessions (id, role, harness, model, repository, workstream, started_at, organization) VALUES
			(1, 'lead_chat', 'claude-code', 'opus', 'owner/shop', 12, '2026-10-01T10:00:00Z', 'owner'),
			(2, 'implementer', 'devin', 'swe-1.5', 'owner/garden', 12, '2026-10-01T10:00:00Z', 'owner'),
			(3, 'reviewer', 'claude-code', 'opus', 'owner/shop', 12, '2026-10-01T10:00:00Z', 'owner')`,
		`INSERT INTO skill_uses (session, organization, repository, role, harness, skill, source, used_at)
			VALUES (3, 'owner', 'owner/shop', 'reviewer', 'claude-code', 'probe', 'harness', '2026-10-02T10:00:00Z')`,
		`INSERT INTO transcript (id, session, time, kind, json) VALUES
			(1, 1, '2026-10-01T10:00:01Z', 'update', '{"update":{"sessionUpdate":"tool_call","toolCallId":"toolu_1","_meta":{"claudeCode":{"toolName":"Skill"}},"rawInput":{}}}'),
			(2, 1, '2026-10-01T10:00:02Z', 'update', '{"update":{"sessionUpdate":"tool_call_update","toolCallId":"toolu_1","_meta":{"claudeCode":{"toolName":"Skill"}},"rawInput":{"skill":"frontend-design"}}}'),
			(3, 1, '2026-10-01T10:00:03Z', 'update', '{"update":{"sessionUpdate":"tool_call_update","toolCallId":"toolu_1","_meta":{"claudeCode":{"toolName":"Skill"}},"rawInput":{"skill":"frontend-design","args":"x"}}}'),
			(4, 1, '2026-10-01T10:00:04Z', 'update', '{"update":{"sessionUpdate":"tool_call","toolCallId":"toolu_2","_meta":{"claudeCode":{"toolName":"Read"}},"rawInput":{"file_path":"a.txt"}}}'),
			(5, 2, '2026-10-01T10:00:05Z', 'update', '{"update":{"sessionUpdate":"tool_call","toolCallId":"call_1#a","rawInput":{"skill":"commit"},"_meta":{"cognition.ai/inferenceToolName":"skill"}}}'),
			(6, 2, '2026-10-01T10:00:06Z', 'update', '{"update":{"sessionUpdate":"tool_call_update","toolCallId":"call_1#a","status":"completed"}}'),
			(7, 3, '2026-10-01T10:00:07Z', 'update', '{"update":{"sessionUpdate":"tool_call_update","toolCallId":"toolu_3","_meta":{"claudeCode":{"toolName":"Skill"}},"rawInput":{"skill":"probe"}}}'),
			(8, 3, '2026-10-01T10:00:08Z', 'agent_message_chunk', '{"update":{"sessionUpdate":"agent_message_chunk","content":{"text":"hi"}}}')`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err = Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	rows, err := db.Query("SELECT session, organization, repository, role, harness, skill, used_at FROM old_skill_uses ORDER BY id")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	type use struct {
		Session                                                int64
		Organization, Repository, Role, Harness, Skill, UsedAt string
	}
	var got []use
	for rows.Next() {
		var u use
		if err := rows.Scan(&u.Session, &u.Organization, &u.Repository, &u.Role, &u.Harness, &u.Skill, &u.UsedAt); err != nil {
			t.Fatal(err)
		}
		got = append(got, u)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	want := []use{
		{1, "owner", "owner/shop", "lead_chat", "claude-code", "frontend-design", "2026-10-01T10:00:02Z"},
		{2, "owner", "owner/garden", "implementer", "devin", "commit", "2026-10-01T10:00:05Z"},
	}
	if !slices.Equal(got, want) {
		t.Errorf("old skill uses = %+v, want %+v", got, want)
	}
}

func TestTheMcpServersMigrationAddsTheTablesAndADeleteOfAServerDeletesItsSelections(t *testing.T) {
	db, err := Open(t.Context(), filepath.Join(t.TempDir(), "mobius.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	for _, statement := range []string{
		`INSERT INTO mcp_servers (id, organization, name, kind, url, headers, command, args, env, updated_at) VALUES
			(1, 'o', 'makeadir', 'http', 'https://example.com/mcp', '[]', '', '[]', '[]', '2026-11-09T10:00:00Z'),
			(2, 'o', 'files', 'stdio', '', '[]', 'files-server', '[]', '[]', '2026-11-09T10:00:00Z')`,
		`INSERT INTO workstream_mcp_servers (repository, workstream, server) VALUES ('o/a', 1, 1), ('o/a', 1, 2), ('o/b', 2, 1)`,
		`DELETE FROM mcp_servers WHERE id = 1`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}

	rows, err := db.Query("SELECT repository, workstream, server FROM workstream_mcp_servers")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var got []string
	for rows.Next() {
		var repository string
		var workstream, server int64
		if err := rows.Scan(&repository, &workstream, &server); err != nil {
			t.Fatal(err)
		}
		got = append(got, fmt.Sprintf("%s#%d:%d", repository, workstream, server))
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if want := []string{"o/a#1:2"}; !slices.Equal(got, want) {
		t.Errorf("selections = %v, want %v", got, want)
	}
	if _, err := db.Exec(`INSERT INTO mcp_servers (organization, name, kind, url, headers, command, args, env, updated_at) VALUES
		('O', 'files', 'stdio', '', '[]', 'x', '[]', '[]', '')`); err == nil {
		t.Error("a second server with the same name in the same organization was added")
	}
}

func TestTheMcpServerOAuthMigrationAddsTheTableAndADeleteOfAServerDeletesItsRow(t *testing.T) {
	db, err := Open(t.Context(), filepath.Join(t.TempDir(), "mobius.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	for _, statement := range []string{
		`INSERT INTO mcp_servers (id, organization, name, kind, url, headers, command, args, env, updated_at) VALUES
			(1, 'o', 'makeadir', 'http', 'https://example.com/mcp', '[]', '', '[]', '[]', '2026-11-09T10:00:00Z'),
			(2, 'o', 'docs', 'http', 'https://docs.example.com/mcp', '[]', '', '[]', '[]', '2026-11-09T10:00:00Z')`,
		`INSERT INTO mcp_server_oauth (server, client_id, client_secret, issuer, token_endpoint, resource, scope, state, code_verifier,
			flow_started_at, access_token, refresh_token, expires_at, failure, updated_at) VALUES
			(1, 'c', '', 'https://auth.example.com', 'https://auth.example.com/token', 'https://example.com/mcp', 'read', '', '', NULL, 'a', 'r', NULL, '', '2026-11-09T10:00:00Z'),
			(2, 'c', '', 'https://auth.example.com', 'https://auth.example.com/token', 'https://docs.example.com/mcp', 'read', '', '', NULL, 'a', 'r', NULL, '', '2026-11-09T10:00:00Z')`,
		`DELETE FROM mcp_servers WHERE id = 1`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}

	var servers []int64
	rows, err := db.Query("SELECT server FROM mcp_server_oauth")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var server int64
		if err := rows.Scan(&server); err != nil {
			t.Fatal(err)
		}
		servers = append(servers, server)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if want := []int64{2}; !slices.Equal(servers, want) {
		t.Errorf("servers with OAuth = %v, want %v", servers, want)
	}
}

func TestTheWorkstreamCreateMigrationKeepsTheRowsAndAcceptsARowWithNoNumber(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20270408000000)
	for _, statement := range []string{
		`INSERT INTO workstreams (id, repository, number, title, body, state, created_at, evergreen, close_pending, finished_at)
			VALUES (5, 'o/a', 12, 'Work', 'Body', 'closed', '2027-03-01T10:00:00Z', 1, 1, '2027-03-02T10:00:00Z')`,
		`INSERT INTO outgoing_changes (integration, repository, number, field, text, status, created_at)
			VALUES ('github', 'o/a', 12, 'body', NULL, 'pending', '2027-03-01T10:00:00Z')`,
		`INSERT INTO pending_actions (organization, repository, workstream, issue, role, tool, arguments, state, time)
			VALUES ('o', 'o/a', 0, 0, 'coordinator', 'create_workstream', '{}', 'pending', '2027-03-01T10:00:00Z')`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	var kept int
	err = db.QueryRow(`SELECT (SELECT count(*) FROM workstreams WHERE id = 5 AND number = 12 AND title = 'Work' AND body = 'Body' AND state = 'closed' AND evergreen = 1 AND close_pending = 1 AND finished_at = '2027-03-02T10:00:00Z')
		+ (SELECT count(*) FROM outgoing_changes WHERE id = 1 AND number = 12 AND workstream IS NULL AND field = 'body' AND status = 'pending')
		+ (SELECT count(*) FROM pending_actions WHERE id = 1 AND created_workstream IS NULL)`).Scan(&kept)
	if err != nil || kept != 3 {
		t.Errorf("kept rows = %d, %v", kept, err)
	}
	var workstream, change int64
	err = db.QueryRow(`INSERT INTO workstreams (repository, title, body, created_at) VALUES ('o/a', 'New', 'Brief', '2027-03-01T10:00:01Z') RETURNING id`).Scan(&workstream)
	if err != nil {
		t.Fatal(err)
	}
	err = db.QueryRow(`INSERT INTO outgoing_changes (integration, repository, workstream, field, status, created_at)
		VALUES ('github', 'o/a', ?, 'create', 'pending', '2027-03-01T10:00:01Z') RETURNING id`, workstream).Scan(&change)
	if err != nil || change != 2 {
		t.Errorf("outgoing id = %d, error = %v", change, err)
	}
	if _, err := db.Exec(`INSERT INTO workstreams (repository, title, body, created_at) VALUES ('o/a', 'Other', 'Brief', '2027-03-01T10:00:02Z')`); err != nil {
		t.Errorf("a second row with no number: %v", err)
	}
	if _, err := db.Exec(`INSERT INTO workstreams (repository, number, title, body, created_at) VALUES ('o/a', 12, 'Copy', 'Brief', '2027-03-01T10:00:03Z')`); err == nil {
		t.Error("the unique index accepts a second row with the number 12")
	}
	if _, err := db.Exec(`UPDATE pending_actions SET created_workstream = ? WHERE id = 1`, workstream); err != nil {
		t.Errorf("created_workstream: %v", err)
	}
}

func TestTheIssueChangesMigrationKeepsTheRowsAndAcceptsBlockers(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20270412000000)
	for _, statement := range []string{
		`INSERT INTO workstreams (id, repository, number, title, body, created_at)
			VALUES (5, 'o/a', 12, 'Work', 'Body', '2027-03-01T10:00:00Z')`,
		`INSERT INTO issues (id, repository, number, title, body, state, author, workstream)
			VALUES (9, 'o/a', 41, 'Task', 'Old', 'open', 'owner', 5)`,
		`INSERT INTO outgoing_changes (integration, repository, number, workstream, field, text, status, created_at) VALUES
			('github', 'o/a', 12, NULL, 'body', NULL, 'sent', '2027-03-01T10:00:00Z'),
			('github', 'o/a', NULL, 5, 'create', NULL, 'pending', '2027-03-01T10:00:01Z')`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	var kept int
	err = db.QueryRow(`SELECT count(*) FROM outgoing_changes
		WHERE (id = 1 AND number = 12 AND workstream IS NULL AND issue IS NULL AND field = 'body' AND status = 'sent')
		   OR (id = 2 AND number IS NULL AND workstream = 5 AND issue IS NULL AND field = 'create' AND status = 'pending')`).Scan(&kept)
	if err != nil || kept != 2 {
		t.Errorf("kept rows = %d, %v", kept, err)
	}
	for i, field := range []string{"blockers", "body"} {
		var id int64
		err := db.QueryRow(`INSERT INTO outgoing_changes (integration, repository, number, issue, field, status, created_at)
			VALUES ('github', 'o/a', 41, 9, ?, 'pending', '2027-03-01T10:00:02Z') RETURNING id`, field).Scan(&id)
		if err != nil || id != int64(3+i) {
			t.Errorf("%s: id = %d, error = %v", field, id, err)
		}
	}
	if _, err := db.Exec(`INSERT INTO outgoing_changes (integration, repository, number, issue, field, status, created_at)
		VALUES ('github', 'o/a', 41, 9, 'unknown', 'pending', '2027-03-01T10:00:03Z')`); err == nil {
		t.Error("the table accepts an unknown field")
	}
}

func TestTheIssueCreateMigrationKeepsTheRowsAndAcceptsParent(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20270414000000)
	for _, statement := range []string{
		`INSERT INTO workstreams (id, repository, number, title, body, created_at)
			VALUES (5, 'o/a', 12, 'Work', 'Body', '2027-03-01T10:00:00Z')`,
		`INSERT INTO issues (id, repository, number, title, body, state, author, workstream)
			VALUES (9, 'o/a', 41, 'Task', 'Old', 'open', 'owner', 5)`,
		`INSERT INTO outgoing_changes (integration, repository, number, workstream, issue, field, text, status, created_at) VALUES
			('github', 'o/a', 12, NULL, NULL, 'body', NULL, 'sent', '2027-03-01T10:00:00Z'),
			('github', 'o/a', NULL, NULL, 9, 'blockers', NULL, 'pending', '2027-03-01T10:00:01Z')`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	var kept int
	err = db.QueryRow(`SELECT count(*) FROM outgoing_changes
		WHERE (id = 1 AND number = 12 AND workstream IS NULL AND issue IS NULL AND field = 'body' AND status = 'sent')
		   OR (id = 2 AND number IS NULL AND workstream IS NULL AND issue = 9 AND field = 'blockers' AND status = 'pending')`).Scan(&kept)
	if err != nil || kept != 2 {
		t.Errorf("kept rows = %d, %v", kept, err)
	}
	var id int64
	err = db.QueryRow(`INSERT INTO outgoing_changes (integration, repository, issue, field, status, created_at)
		VALUES ('github', 'o/a', 9, 'parent', 'pending', '2027-03-01T10:00:02Z') RETURNING id`).Scan(&id)
	if err != nil || id != 3 {
		t.Errorf("parent: id = %d, error = %v", id, err)
	}
	if _, err := db.Exec(`INSERT INTO outgoing_changes (integration, repository, issue, field, status, created_at)
		VALUES ('github', 'o/a', 9, 'unknown', 'pending', '2027-03-01T10:00:03Z')`); err == nil {
		t.Error("the table accepts an unknown field")
	}
}

func TestTheTreeChangesMigrationKeepsTheRowsAndAcceptsParentAndBlockers(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20270416000000)
	for _, statement := range []string{
		`INSERT INTO incoming_changes (id, integration, external_id, repository, number, field, change, actor, metadata, status, created_at)
			VALUES (7, 'github', '70', 'o/a', 1, 'autopilot', 'labeled', 'owner', '{"label":"mobius:autopilot"}', 'pending', '2027-03-01T10:00:00Z')`,
		`INSERT INTO own_writes (id, integration, repository, number, field, metadata, created_at)
			VALUES (8, 'github', 'o/a', 1, 'skills', '{"label":"mobius:skills","change":"labeled"}', '2027-03-01T10:00:00Z')`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Exec(`INSERT INTO incoming_changes (integration, external_id, repository, number, field, change, actor, status, created_at)
		VALUES ('github', 'old-parent', 'o/a', 41, 'parent', 'added', 'owner', 'pending', '2027-03-01T10:00:00Z')`); err == nil {
		t.Fatal("the old incoming_changes accepts parent")
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	var kept int
	err = db.QueryRow(`SELECT (SELECT count(*) FROM incoming_changes WHERE id = 7 AND external_id = '70' AND status = 'pending')
		+ (SELECT count(*) FROM own_writes WHERE id = 8 AND field = 'skills')`).Scan(&kept)
	if err != nil || kept != 2 {
		t.Errorf("kept rows = %d, %v", kept, err)
	}
	for _, field := range []string{"parent", "blockers"} {
		for _, change := range []string{"added", "removed"} {
			if _, err := db.Exec(`INSERT INTO incoming_changes (integration, external_id, repository, number, field, change, actor, metadata, status, created_at)
				VALUES ('github', ?, 'o/a', 41, ?, ?, 'owner', '{}', 'pending', '2027-03-01T10:00:01Z')`, field+"-"+change, field, change); err != nil {
				t.Errorf("incoming %s %s: %v", field, change, err)
			}
		}
		if _, err := db.Exec(`INSERT INTO own_writes (integration, repository, number, field, metadata, created_at)
			VALUES ('github', 'o/a', 41, ?, '{}', '2027-03-01T10:00:01Z')`, field); err != nil {
			t.Errorf("own write %s: %v", field, err)
		}
	}
	var indexes int
	err = db.QueryRow(`SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name IN ('incoming_changes_external', 'incoming_changes_pending', 'own_writes_item')`).Scan(&indexes)
	if err != nil || indexes != 3 {
		t.Errorf("indexes = %d, %v", indexes, err)
	}
}

func TestTheIssueTextChangesMigrationKeepsTheRowsAndAcceptsBodyAndKind(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20270420000000)
	for _, statement := range []string{
		`INSERT INTO workstreams (id, repository, number, title, body, created_at)
			VALUES (5, 'o/a', 12, 'Work', 'Body', '2027-03-01T10:00:00Z')`,
		`INSERT INTO issues (id, repository, number, title, body, state, author, workstream)
			VALUES (9, 'o/a', 41, 'Task', 'Old', 'open', 'owner', 5)`,
		`INSERT INTO outgoing_changes (integration, repository, number, workstream, issue, field, text, status, created_at)
			VALUES ('github', 'o/a', 41, NULL, 9, 'body', NULL, 'sent', '2027-03-01T10:00:00Z')`,
		`INSERT INTO incoming_changes (id, integration, external_id, repository, number, field, change, actor, metadata, status, created_at)
			VALUES (7, 'github', '70', 'o/a', 41, 'title', 'renamed', 'owner', '{"title":"New"}', 'pending', '2027-03-01T10:00:00Z')`,
		`INSERT INTO own_writes (id, integration, repository, number, field, metadata, created_at)
			VALUES (8, 'github', 'o/a', 41, 'title', '{"label":"","change":"renamed"}', '2027-03-01T10:00:00Z')`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Exec(`INSERT INTO own_writes (integration, repository, number, field, metadata, created_at)
		VALUES ('github', 'o/a', 41, 'body', '{}', '2027-03-01T10:00:00Z')`); err == nil {
		t.Fatal("the old own_writes accepts body")
	}
	if _, err := db.Exec(`INSERT INTO incoming_changes (integration, external_id, repository, number, field, change, actor, status, created_at)
		VALUES ('github', 'old-kind', 'o/a', 41, 'kind', 'labeled', 'owner', 'pending', '2027-03-01T10:00:00Z')`); err == nil {
		t.Fatal("the old incoming_changes accepts kind")
	}
	if _, err := db.Exec(`INSERT INTO outgoing_changes (integration, repository, number, issue, field, status, created_at)
		VALUES ('github', 'o/a', 41, 9, 'kind', 'pending', '2027-03-01T10:00:00Z')`); err == nil {
		t.Fatal("the old outgoing_changes accepts kind")
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	var kept int
	err = db.QueryRow(`SELECT (SELECT count(*) FROM outgoing_changes WHERE id = 1 AND issue = 9 AND field = 'body' AND status = 'sent')
		+ (SELECT count(*) FROM incoming_changes WHERE id = 7 AND external_id = '70' AND field = 'title' AND status = 'pending')
		+ (SELECT count(*) FROM own_writes WHERE id = 8 AND field = 'title')`).Scan(&kept)
	if err != nil || kept != 3 {
		t.Errorf("kept rows = %d, %v", kept, err)
	}
	if _, err := db.Exec(`INSERT INTO incoming_changes (integration, external_id, repository, number, field, change, actor, metadata, status, created_at)
		VALUES ('github', 'kind-1', 'o/a', 41, 'kind', 'labeled', 'owner', '{"label":"mobius:project"}', 'pending', '2027-03-01T10:00:01Z')`); err != nil {
		t.Errorf("incoming kind: %v", err)
	}
	for _, field := range []string{"body", "kind"} {
		if _, err := db.Exec(`INSERT INTO own_writes (integration, repository, number, field, metadata, created_at)
			VALUES ('github', 'o/a', 41, ?, '{}', '2027-03-01T10:00:01Z')`, field); err != nil {
			t.Errorf("own write %s: %v", field, err)
		}
	}
	var outID int64
	err = db.QueryRow(`INSERT INTO outgoing_changes (integration, repository, number, issue, field, status, created_at)
		VALUES ('github', 'o/a', 41, 9, 'kind', 'pending', '2027-03-01T10:00:01Z') RETURNING id`).Scan(&outID)
	if err != nil || outID != 2 {
		t.Errorf("outgoing kind: id = %d, err = %v", outID, err)
	}
	var indexes int
	err = db.QueryRow(`SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name IN ('incoming_changes_external', 'incoming_changes_pending', 'own_writes_item', 'outgoing_changes_pending')`).Scan(&indexes)
	if err != nil || indexes != 4 {
		t.Errorf("indexes = %d, %v", indexes, err)
	}
}

func TestABreakWaitsWhileAFailureWithAPlaceOfItHasAPendingCreate(t *testing.T) {
	db, err := Open(t.Context(), filepath.Join(t.TempDir(), "mobius.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	for _, statement := range []string{
		`INSERT INTO ci_breaks (id, repository, workflow_id, workflow_name, run_id, run_url, run_attempt, result, started_at)
			VALUES (1, 'o/a', 7, 'ci', 1, '', 1, 'hard', '2027-03-01T10:00:00Z')`,
		`INSERT INTO ci_failures (id, repository, reason, created_at, issue_row) VALUES (1, 'o/a', 'Fails.', '2027-03-01T10:00:00Z', 9)`,
		`INSERT INTO ci_failure_places (failure, ci_break, head, job_urls, lines, created_at) VALUES (1, 1, 'abc', '', '', '2027-03-01T10:00:00Z')`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}

	waiting, err := New(db).ListCIBreaksWithoutIssue(t.Context(), "o/a")
	if err != nil || len(waiting) != 0 {
		t.Errorf("breaks = %v, %v", waiting, err)
	}
	if _, err := db.Exec(`UPDATE ci_failures SET issue_row = NULL`); err != nil {
		t.Fatal(err)
	}
	cleared, err := New(db).ListCIBreaksWithoutIssue(t.Context(), "o/a")
	if err != nil || len(cleared) != 1 {
		t.Errorf("breaks = %v, %v", cleared, err)
	}
}

func TestTheRecordIssuesMigrationMakesANegativeIssueARowWithAPendingParentChange(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20270415000000)
	for _, statement := range []string{
		`INSERT INTO workstreams (id, repository, number, title, body, state, created_at, maintenance)
			VALUES (5, 'o/a', 20, 'Maintenance', '', 'open', '2027-03-01T10:00:00Z', 1)`,
		`INSERT INTO ci_breaks (repository, workflow_id, workflow_name, run_id, run_url, run_attempt, result, issue, started_at)
			VALUES ('o/b', 7, 'ci', 1, '', 1, 'hard', -30, '2027-03-01T10:00:00Z')`,
		`INSERT INTO ci_failures (repository, reason, created_at, issue) VALUES ('o/b', 'Fails.', '2027-03-01T10:00:00Z', -30)`,
		`INSERT INTO check_timeouts (repository, task_issue, session, timeout, output, issue, created_at)
			VALUES ('o/b', 41, 1, '15m', '', -31, '2027-03-01T10:00:00Z')`,
		`INSERT INTO init_failures (repository, task_issue, session, commit_sha, result, output, issue, created_at)
			VALUES ('o/b', 41, 1, 'abc', 'fail', '', 32, '2027-03-01T10:00:00Z')`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	var positive int
	err = db.QueryRow(`SELECT (SELECT count(*) FROM ci_breaks WHERE issue = 30)
		+ (SELECT count(*) FROM ci_failures WHERE issue = 30)
		+ (SELECT count(*) FROM check_timeouts WHERE issue = 31)
		+ (SELECT count(*) FROM init_failures WHERE issue = 32)`).Scan(&positive)
	if err != nil || positive != 4 {
		t.Errorf("records with a positive issue = %d, %v", positive, err)
	}
	var rows int
	err = db.QueryRow(`SELECT count(*) FROM issues WHERE repository = 'o/b' AND number IN (30, 31) AND workstream = 5 AND state = 'open'`).Scan(&rows)
	if err != nil || rows != 2 {
		t.Errorf("rows = %d, %v", rows, err)
	}
	var changes int
	err = db.QueryRow(`SELECT count(*) FROM outgoing_changes c JOIN issues i ON i.id = c.issue
		WHERE c.field = 'parent' AND c.status = 'pending' AND c.repository = 'o/b' AND i.number IN (30, 31)`).Scan(&changes)
	if err != nil || changes != 2 {
		t.Errorf("parent changes = %d, %v", changes, err)
	}
	if err := db.QueryRow(`SELECT count(*) FROM issues WHERE number = 32`).Scan(&rows); err != nil || rows != 0 {
		t.Errorf("rows of the positive issue = %d, %v", rows, err)
	}
}

func TestTheBucketsMigrationMovesTheRowsOfWorkstreamBucketsIntoTheMetadataOfTheWorkstreams(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20270421000000)
	for _, statement := range []string{
		`INSERT INTO workstreams (id, repository, number, title, body, state, created_at, metadata) VALUES
			(5, 'o/a', 12, 'Plans', '', 'open', '2027-03-01T10:00:00Z',
			 '{"github": {"nested": [], "buckets": [{"number": 41, "state": "open", "title": "Bucket 1 of #12"}, {"number": 40, "state": "closed", "title": "Bucket 0 of #12"}]}}'),
			(6, 'o/a', 20, 'Billing', '', 'open', '2027-03-01T10:00:00Z', '{}'),
			(7, 'o/a', 30, 'Search', '', 'open', '2027-03-01T10:00:00Z', '{}')`,
		`INSERT INTO workstream_buckets (repository, workstream, issue, closed) VALUES
			('o/a', 12, 41, 0), ('o/a', 12, 42, 1), ('o/a', 20, 50, 0)`,
		`INSERT INTO own_writes (id, integration, repository, number, field, metadata, created_at)
			VALUES (8, 'github', 'o/a', 1, 'body', '{}', '2027-03-01T10:00:00Z')`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	buckets := func(number int64) string {
		var got string
		err := db.QueryRow(`SELECT coalesce((SELECT group_concat(json_extract(b.value, '$.number') || ':' || json_extract(b.value, '$.state') || ':' || coalesce(json_extract(b.value, '$.pending'), 0), ',')
			FROM (SELECT value FROM json_each(w.metadata, '$.github.buckets') ORDER BY json_extract(value, '$.number')) b), '')
			FROM workstreams w WHERE w.repository = 'o/a' AND w.number = ?`, number).Scan(&got)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	if got, want := buckets(12), "40:closed:0,41:open:1,42:closed:1"; got != want {
		t.Errorf("buckets of #12 = %q, want %q", got, want)
	}
	if got, want := buckets(20), "50:open:1"; got != want {
		t.Errorf("buckets of #20 = %q, want %q", got, want)
	}
	if got := buckets(30); got != "" {
		t.Errorf("buckets of #30 = %q", got)
	}
	var nested string
	if err := db.QueryRow(`SELECT json_extract(metadata, '$.github.nested') FROM workstreams WHERE number = 12`).Scan(&nested); err != nil || nested != "[]" {
		t.Errorf("nested of #12 = %q, %v", nested, err)
	}
	var tables int
	if err := db.QueryRow(`SELECT count(*) FROM sqlite_master WHERE name = 'workstream_buckets'`).Scan(&tables); err != nil || tables != 0 {
		t.Errorf("tables workstream_buckets = %d, %v", tables, err)
	}
	var kept int
	if err := db.QueryRow(`SELECT count(*) FROM own_writes WHERE id = 8 AND field = 'body'`).Scan(&kept); err != nil || kept != 1 {
		t.Errorf("kept own writes = %d, %v", kept, err)
	}
	for _, field := range []string{"body", "kind", "bucket"} {
		if _, err := db.Exec(`INSERT INTO own_writes (integration, repository, number, field, metadata, created_at)
			VALUES ('github', 'o/a', 2, ?, '{}', '2027-03-01T10:00:01Z')`, field); err != nil {
			t.Errorf("own write %s: %v", field, err)
		}
	}
	if _, err := db.Exec(`INSERT INTO own_writes (integration, repository, number, field, metadata, created_at)
		VALUES ('github', 'o/a', 2, 'unknown', '{}', '2027-03-01T10:00:01Z')`); err == nil {
		t.Error("own_writes accepts an unknown field")
	}
}

func TestTheIssueTriageMigrationSetsTriageFromTheLabelsAndKeepsTheChangeRows(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20270422000000)
	for _, statement := range []string{
		`INSERT INTO issues (id, repository, number, title, body, state, author, metadata) VALUES
			(1, 'o/a', 41, 'Triaged', '', 'open', 'owner', '{"github": {"id": 1, "labels": ["mobius:ready", "mobius:triage"]}}'),
			(2, 'o/a', 42, 'Plain', '', 'open', 'owner', '{"github": {"id": 2, "labels": ["mobius:ready"]}}'),
			(3, 'o/a', 43, 'No labels', '', 'open', 'owner', '{}')`,
		`INSERT INTO own_writes (id, integration, repository, number, field, metadata, created_at)
			VALUES (8, 'github', 'o/a', 41, 'kind', '{}', '2027-03-01T10:00:00Z')`,
		`INSERT INTO incoming_changes (id, integration, external_id, repository, number, field, change, actor, status, created_at)
			VALUES (9, 'github', '77', 'o/a', 41, 'kind', 'labeled', 'owner', 'done', '2027-03-01T10:00:00Z')`,
		`INSERT INTO outgoing_changes (id, integration, repository, number, field, status, created_at)
			VALUES (10, 'github', 'o/a', 41, 'kind', 'sent', '2027-03-01T10:00:00Z')`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	var got string
	if err := db.QueryRow(`SELECT group_concat(number || ':' || triage, ',') FROM (SELECT number, triage FROM issues ORDER BY number)`).Scan(&got); err != nil || got != "41:1,42:0,43:0" {
		t.Errorf("triage = %q, %v", got, err)
	}
	for table, id := range map[string]int{"own_writes": 8, "incoming_changes": 9, "outgoing_changes": 10} {
		var kept int
		if err := db.QueryRow(`SELECT count(*) FROM `+table+` WHERE id = ? AND field = 'kind'`, id).Scan(&kept); err != nil || kept != 1 {
			t.Errorf("kept rows of %s = %d, %v", table, kept, err)
		}
	}
	for _, statement := range []string{
		`INSERT INTO own_writes (integration, repository, number, field, metadata, created_at)
			VALUES ('github', 'o/a', 41, 'triage', '{}', '2027-03-01T10:00:01Z')`,
		`INSERT INTO incoming_changes (integration, external_id, repository, number, field, change, actor, status, created_at)
			VALUES ('github', '78', 'o/a', 41, 'triage', 'labeled', 'owner', 'pending', '2027-03-01T10:00:01Z')`,
		`INSERT INTO outgoing_changes (integration, repository, number, field, status, created_at)
			VALUES ('github', 'o/a', 41, 'triage', 'pending', '2027-03-01T10:00:01Z')`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Errorf("%s: %v", statement, err)
		}
	}
}

func TestTheIssueStartMigrationAddsTheColumnsDropsReadyCursorsAndKeepsTheChangeRows(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20270423000000)
	for _, statement := range []string{
		`INSERT INTO issues (id, repository, number, title, body, state, author, metadata) VALUES
			(1, 'o/a', 41, 'One', '', 'open', 'owner', '{}')`,
		`INSERT INTO sync_cursors (repository, endpoint, etag) VALUES
			('o/a', 'ready', '"r1"'),
			('o/a', 'issues', '"i1"')`,
		`INSERT INTO own_writes (id, integration, repository, number, field, metadata, created_at)
			VALUES (8, 'github', 'o/a', 41, 'triage', '{}', '2027-03-01T10:00:00Z')`,
		`INSERT INTO incoming_changes (id, integration, external_id, repository, number, field, change, actor, status, created_at)
			VALUES (9, 'github', '77', 'o/a', 41, 'triage', 'labeled', 'owner', 'done', '2027-03-01T10:00:00Z')`,
		`INSERT INTO outgoing_changes (id, integration, repository, number, field, status, created_at)
			VALUES (10, 'github', 'o/a', 41, 'triage', 'sent', '2027-03-01T10:00:00Z')`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	var requestedAt sql.NullString
	var requestedBy string
	if err := db.QueryRow(`SELECT start_requested_at, start_requested_by FROM issues WHERE id = 1`).Scan(&requestedAt, &requestedBy); err != nil || requestedAt.Valid || requestedBy != "" {
		t.Errorf("start = %+v, %q, %v", requestedAt, requestedBy, err)
	}
	var cursors string
	if err := db.QueryRow(`SELECT coalesce(group_concat(endpoint, ','), '') FROM (SELECT endpoint FROM sync_cursors ORDER BY endpoint)`).Scan(&cursors); err != nil || cursors != "issues,ready_upgrade" {
		t.Errorf("cursors = %q, %v", cursors, err)
	}
	for table, id := range map[string]int{"own_writes": 8, "incoming_changes": 9, "outgoing_changes": 10} {
		var kept int
		if err := db.QueryRow(`SELECT count(*) FROM `+table+` WHERE id = ? AND field = 'triage'`, id).Scan(&kept); err != nil || kept != 1 {
			t.Errorf("kept rows of %s = %d, %v", table, kept, err)
		}
	}
	for _, statement := range []string{
		`INSERT INTO own_writes (integration, repository, number, field, metadata, created_at)
			VALUES ('github', 'o/a', 41, 'start', '{}', '2027-03-01T10:00:01Z')`,
		`INSERT INTO incoming_changes (integration, external_id, repository, number, field, change, actor, status, created_at)
			VALUES ('github', '78', 'o/a', 41, 'start', 'labeled', 'owner', 'pending', '2027-03-01T10:00:01Z')`,
		`INSERT INTO outgoing_changes (integration, repository, number, field, status, created_at)
			VALUES ('github', 'o/a', 41, 'start', 'pending', '2027-03-01T10:00:01Z')`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Errorf("%s: %v", statement, err)
		}
	}
}

func TestTheTriageCursorsMigrationDeletesTheTriageCursorsAndKeepsTheOthers(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20270424000000)
	if _, err := db.Exec(`INSERT INTO sync_cursors (repository, endpoint, since) VALUES
		('o/a', 'triage/41', '2027-03-01T10:00:00Z'),
		('o/a', 'triage/42', '2027-03-01T10:00:00Z'),
		('o/b', 'triage/41', '2027-03-01T10:00:00Z'),
		('o/a', 'issues', '2027-03-01T10:00:00Z'),
		('o/a', 'ready', NULL)`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	var got string
	if err := db.QueryRow(`SELECT group_concat(endpoint, ',') FROM (SELECT endpoint FROM sync_cursors ORDER BY endpoint)`).Scan(&got); err != nil || got != "issues,ready" {
		t.Errorf("endpoints = %q, %v", got, err)
	}
}

func TestTheTotalRoundsMigrationCopiesTheRoundsOfEachTask(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20270430000000)
	if _, err := db.Exec(`INSERT INTO tasks (repository, issue, workstream, state, dispatched_at, fix_rounds, review_rounds) VALUES
		('o/a', 41, 1, 'working', '2027-03-01T10:00:00Z', 3, 5),
		('o/a', 42, 1, 'ended', '2027-03-01T10:00:00Z', 0, 0)`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	var got string
	if err := db.QueryRow(`SELECT group_concat(issue || ':' || total_fix_rounds || ':' || total_review_rounds, ',') FROM (SELECT * FROM tasks ORDER BY issue)`).Scan(&got); err != nil || got != "41:3:5,42:0:0" {
		t.Errorf("totals = %q, %v", got, err)
	}
}

func TestTheQueueWaitMigrationAddsAnEmptyColumnToTheSessionsAndKeepsTheQueueReason(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20270501000000)
	if _, err := db.Exec(`INSERT INTO sessions (id, role, harness, model, organization, repository, workstream_repository, workstream, started_at, queue_reason)
		VALUES (1, 'implementer', 'devin', 'swe', 'o', 'o/a', 'o/a', 1, '2027-03-01T10:00:00Z', 'waits for a check slot')`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	var reason string
	var wait sql.NullString
	if err := db.QueryRow(`SELECT queue_reason, queue_wait FROM sessions WHERE id = 1`).Scan(&reason, &wait); err != nil || reason != "waits for a check slot" || wait.Valid {
		t.Errorf("reason = %q, wait = %+v, %v", reason, wait, err)
	}
	if _, err := db.Exec(`UPDATE sessions SET queue_wait = 'check_slot' WHERE id = 1`); err != nil {
		t.Errorf("write the wait: %v", err)
	}
}

func TestTheStateLabelsMigrationKeepsTheChangeRowsAndAcceptsTheNewField(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20270429000000)
	for _, statement := range []string{
		`INSERT INTO own_writes (id, integration, repository, number, field, metadata, created_at)
			VALUES (8, 'github', 'o/a', 41, 'start', '{}', '2027-03-01T10:00:00Z')`,
		`INSERT INTO incoming_changes (id, integration, external_id, repository, number, field, change, actor, status, created_at)
			VALUES (9, 'github', '77', 'o/a', 41, 'start', 'labeled', 'owner', 'done', '2027-03-01T10:00:00Z')`,
		`INSERT INTO outgoing_changes (id, integration, repository, number, field, status, created_at)
			VALUES (10, 'github', 'o/a', 41, 'start', 'sent', '2027-03-01T10:00:00Z')`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	for table, id := range map[string]int{"own_writes": 8, "incoming_changes": 9, "outgoing_changes": 10} {
		var kept int
		if err := db.QueryRow(`SELECT count(*) FROM `+table+` WHERE id = ? AND field = 'start'`, id).Scan(&kept); err != nil || kept != 1 {
			t.Errorf("kept rows of %s = %d, %v", table, kept, err)
		}
	}
	for _, statement := range []string{
		`INSERT INTO own_writes (integration, repository, number, field, metadata, created_at)
			VALUES ('github', 'o/a', 41, 'state_labels', '{}', '2027-03-01T10:00:01Z')`,
		`INSERT INTO incoming_changes (integration, external_id, repository, number, field, change, actor, status, created_at)
			VALUES ('github', '78', 'o/a', 41, 'state_labels', 'unlabeled', 'owner', 'pending', '2027-03-01T10:00:01Z')`,
		`INSERT INTO outgoing_changes (integration, repository, number, field, status, created_at)
			VALUES ('github', 'o/a', 41, 'state_labels', 'pending', '2027-03-01T10:00:01Z')`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Errorf("%s: %v", statement, err)
		}
	}
}

func TestTheQuestionCommentMigrationKeepsTheOutgoingChangesAndAddsTheInboxMetadata(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20270501000000)
	for _, statement := range []string{
		`INSERT INTO outgoing_changes (id, integration, repository, number, field, text, status, created_at)
			VALUES (10, 'github', 'o/a', 41, 'comment', 'Sent', 'sent', '2027-03-01T10:00:00Z')`,
		`INSERT INTO outgoing_changes (id, integration, repository, number, field, text, status, created_at)
			VALUES (11, 'github', 'o/a', 41, 'comment', 'Pending', 'pending', '2027-03-01T10:00:01Z')`,
		`INSERT INTO inbox_items (id, kind, organization, repository, workstream_repository, workstream, issue, text, link, time)
			VALUES (5, 'question', 'o', 'o/a', 'o/a', 1, 41, 'Ask', '', '2027-03-01T10:00:00Z')`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	var kept int
	err = db.QueryRow(`SELECT count(*) FROM outgoing_changes WHERE (id, field, text, status) IN ((10, 'comment', 'Sent', 'sent'), (11, 'comment', 'Pending', 'pending'))`).Scan(&kept)
	if err != nil || kept != 2 {
		t.Errorf("kept rows = %d, %v", kept, err)
	}
	var metadata string
	if err := db.QueryRow(`SELECT metadata FROM inbox_items WHERE id = 5`).Scan(&metadata); err != nil || metadata != "{}" {
		t.Errorf("metadata = %q, %v", metadata, err)
	}
	var id int64
	err = db.QueryRow(`INSERT INTO outgoing_changes (integration, repository, number, field, text, status, created_at)
		VALUES ('github', 'o/a', 41, 'question', 'Ask', 'pending', '2027-03-01T10:00:02Z') RETURNING id`).Scan(&id)
	if err != nil || id != 12 {
		t.Errorf("question: id = %d, error = %v", id, err)
	}
	if _, err := db.Exec(`INSERT INTO outgoing_changes (integration, repository, number, field, status, created_at)
		VALUES ('github', 'o/a', 41, 'unknown', 'pending', '2027-03-01T10:00:03Z')`); err == nil {
		t.Error("the table accepts an unknown field")
	}
}

func TestTheInboxItemLookupMigrationAddsTheIndex(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20270608000000)
	var indexes int
	err := db.QueryRow(`SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name = 'inbox_items_lookup'`).Scan(&indexes)
	if err != nil || indexes != 0 {
		t.Fatalf("indexes before = %d, %v", indexes, err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err = Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	err = db.QueryRow(`SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name = 'inbox_items_lookup'`).Scan(&indexes)
	if err != nil || indexes != 1 {
		t.Errorf("indexes after = %d, %v", indexes, err)
	}
	var plan string
	err = db.QueryRow(`EXPLAIN QUERY PLAN SELECT 1 FROM inbox_items WHERE repository = 'o/a' AND issue = 1 AND kind = 'question' AND dismissed_at IS NULL`).Scan(new(int), new(int), new(int), &plan)
	if err != nil || !strings.Contains(plan, "inbox_items_lookup") {
		t.Errorf("plan = %q, %v", plan, err)
	}
}

func TestTheEditWorkstreamMigrationRenamesTheToolOfAWaitingAction(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobius.db")
	db := openBefore(t, path, 20270622000000)
	if _, err := db.Exec(`INSERT INTO pending_actions (organization, repository, workstream, issue, role, tool, arguments, state, time)
		VALUES ('owner', 'owner/shop', 12, 0, 'lead', 'edit_brief', '{"brief":"B.","reason":"R."}', 'pending', '2026-10-04T10:00:00Z')`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	var tool string
	if err := db.QueryRow("SELECT tool FROM pending_actions").Scan(&tool); err != nil || tool != "edit_workstream" {
		t.Errorf("tool = %q, %v", tool, err)
	}
}

func TestOpenSetsSynchronousNormalInWALMode(t *testing.T) {
	db, err := Open(t.Context(), filepath.Join(t.TempDir(), "mobius.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	var mode string
	if err := db.QueryRow("PRAGMA journal_mode").Scan(&mode); err != nil || mode != "wal" {
		t.Errorf("journal_mode = %q, %v; want wal", mode, err)
	}
	var sync int
	if err := db.QueryRow("PRAGMA synchronous").Scan(&sync); err != nil || sync != 1 {
		t.Errorf("synchronous = %d, %v; want 1 (NORMAL)", sync, err)
	}
}
