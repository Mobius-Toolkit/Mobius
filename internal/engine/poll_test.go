package engine_test

import (
	"database/sql"
	"errors"
	"log"
	"os"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

const shop = "owner/shop"

// startServer starts a server with the data in dataDir, runs the SQL statement before when it is not empty, and then adds
// the App that is installed on owner/shop. The first poll comes after the App.
func startServer(t *testing.T, fake *testkit.FakeGitHub, dataDir, before string) *testserver.Server {
	t.Helper()
	return startServerWith(t, fake, testserver.Config(t, dataDir), before)
}

// startServerWithHarness is startServer with the fake agent as each Harness. It waits for the access check of each Role
// binding, so no session waits for the check.
func startServerWithHarness(t *testing.T, fake *testkit.FakeGitHub, dataDir string) *testserver.Server {
	t.Helper()
	testkit.InstallFakeAgent(t, dataDir, options)
	server := startServer(t, fake, dataDir, "")
	testkit.WaitFor(t, server.Engine.AccessChecked)
	return server
}

// startServerWith is startServer with the config cfg.
func startServerWith(t *testing.T, fake *testkit.FakeGitHub, cfg *config.Config, before string) *testserver.Server {
	t.Helper()
	fake.AddRepository(shop)
	return startServerOnAddedRepository(t, fake, cfg, before)
}

// startServerOnAddedRepository is startServerWith for a fake GitHub that already has owner/shop.
func startServerOnAddedRepository(t *testing.T, fake *testkit.FakeGitHub, cfg *config.Config, before string) *testserver.Server {
	t.Helper()
	return startAddedRepository(t, fake, cfg, before, testserver.StartWith)
}

// startServerKeepingMissingItems is startServerOnAddedRepository, and the check adds the items of the missing
// Workstreams of owner.
func startServerKeepingMissingItems(t *testing.T, fake *testkit.FakeGitHub, cfg *config.Config, before string) *testserver.Server {
	t.Helper()
	return startAddedRepository(t, fake, cfg, before, testserver.StartKeepingMissingItems)
}

func startAddedRepository(t *testing.T, fake *testkit.FakeGitHub, cfg *config.Config, before string, start func(testing.TB, *config.Config, string) *testserver.Server) *testserver.Server {
	t.Helper()
	server := start(t, cfg, fake.URL)
	if before != "" {
		if _, err := server.DB.Exec(before); err != nil {
			t.Fatal(err)
		}
	}
	seedSettings(t, server, fake)
	_, err := server.DB.Exec("INSERT INTO github_apps (app_id, slug, private_key, client_id, client_secret) VALUES (?, ?, ?, ?, ?)",
		testkit.AppID, testkit.AppSlug, testkit.AppPrivateKey, testkit.AppClientID, testkit.AppClientSecret)
	if err != nil {
		t.Fatal(err)
	}
	return server
}

// seedSettings gives each Workstream issue of owner/shop that has mobius:autopilot or mobius:auto-merge its row in
// workstreams, as a database that Mobius kept from an earlier run. The poll gives a new Workstream the level Off, and
// takes no level from a label.
func seedSettings(t *testing.T, server *testserver.Server, fake *testkit.FakeGitHub) {
	t.Helper()
	numbers := slices.Concat(fake.IssuesWithLabel(shop, "mobius:autopilot"), fake.IssuesWithLabel(shop, "mobius:auto-merge"))
	for _, number := range slices.Compact(slices.Sorted(slices.Values(numbers))) {
		title, body := fake.Issue(shop, number)
		labels := fake.Labels(shop, number)
		_, err := server.DB.Exec("INSERT INTO workstreams (repository, number, title, body, state, created_at, autopilot, auto_merge, evergreen, maintenance, skills) VALUES (?, ?, ?, ?, 'open', '2026-10-04T10:00:00Z', ?, ?, ?, ?, ?)",
			shop, number, title, server.Engine.WithoutChatLink(shop, number, body),
			slices.Contains(labels, "mobius:autopilot"), slices.Contains(labels, "mobius:auto-merge"),
			slices.Contains(labels, "mobius:evergreen"), slices.Contains(labels, "mobius:maintenance"), slices.Contains(labels, "mobius:skills"))
		if err != nil {
			t.Fatal(err)
		}
	}
}

func cursor(t *testing.T, server *testserver.Server) (since, etag sql.NullString) {
	t.Helper()
	err := server.DB.QueryRow("SELECT since, etag FROM sync_cursors WHERE repository = ? AND endpoint = 'issues'", shop).Scan(&since, &etag)
	if err != nil {
		t.Fatal(err)
	}
	return since, etag
}

// The poll fixes the labels of a managed repository at its first sight, one time in a run of the server.
func TestAPollFixesTheLabelsOfAManagedRepositoryOneTime(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddRepositoryLabel(shop, "mobius:working", "ededed", "Custom description")
	fake.AddRepositoryLabel(shop, "bug", "d73a4a", "Something is wrong")
	startServer(t, fake, t.TempDir(), "")

	labels := testkit.WaitForValue(t, func() ([]testkit.Label, bool) {
		labels := fake.RepositoryLabels(shop)
		return labels, len(labels) == 14
	})

	want := []testkit.Label{
		{Name: "bug", Color: "d73a4a", Description: "Something is wrong"},
		{Name: "mobius:auto-merge", Color: "1D76DB", Description: "Mobius merges each pull request of this Workstream after the Lead approves it"},
		{Name: "mobius:autopilot", Color: "1D76DB", Description: "Mobius dispatches the ready tasks of this Workstream"},
		{Name: "mobius:bucket", Color: "EDEDED", Description: "Mobius bucket: an issue that holds sub-issues of a Workstream"},
		{Name: "mobius:evergreen", Color: "0052CC", Description: "Mobius Workstream with no end: it is not complete when it has no open task"},
		{Name: "mobius:maintenance", Color: "BFDADC", Description: "Mobius evergreen Workstream that gets the task issues of the Curator"},
		{Name: "mobius:needs-human", Color: "D93F0B", Description: "The task stopped and needs a human"},
		{Name: "mobius:question", Color: "C5A3F5", Description: "Mobius waits for an answer from a human"},
		{Name: "mobius:ready", Color: "0E8A16", Description: "Mobius can dispatch this task"},
		{Name: "mobius:review", Color: "006B75", Description: "The pull request waits for a human review"},
		{Name: "mobius:skills", Color: "C2E0C6", Description: "Mobius evergreen Workstream that gets the proposals for the skill repository"},
		{Name: "mobius:triage", Color: "FEF2C0", Description: "The Owner must accept this task before Mobius can start it"},
		{Name: "mobius:working", Color: "FBCA04", Description: "Custom description"},
		{Name: "mobius:workstream", Color: "5319E7", Description: "Mobius Workstream: a parent issue for a group of tasks"},
	}
	if !reflect.DeepEqual(labels, want) {
		t.Errorf("labels = %v", labels)
	}
	if got := fake.LabelPatches(shop); !reflect.DeepEqual(got, []string{"mobius:working"}) {
		t.Errorf("patches = %v", got)
	}

	polls := fake.NotModifiedCount()
	fake.DeleteRepositoryLabel(shop, "mobius:ready")
	testkit.WaitFor(t, func() bool { return fake.NotModifiedCount() >= polls+2 })

	if got := fake.RepositoryLabels(shop); len(got) != 13 {
		t.Errorf("labels = %v", got)
	}
	if got := fake.LabelPatches(shop); !reflect.DeepEqual(got, []string{"mobius:working"}) {
		t.Errorf("patches = %v", got)
	}
}

func TestThePollMovesTheCursorToTheLastChangeAndSendsTheETag(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddIssue(shop, 1, "First")
	fake.AddIssue(shop, 2, "Second")
	server := startServer(t, fake, t.TempDir(), "")

	server.WaitForFirstPoll(t, shop)

	since, etag := cursor(t, server)
	first, err := time.Parse(time.RFC3339, since.String)
	if err != nil || !etag.Valid {
		t.Fatalf("cursor = %v, %v: %v", since, etag, err)
	}
	// The issue list has no change, so GitHub answers 304 to the ETag.
	polls := fake.NotModifiedCount()
	testkit.WaitFor(t, func() bool { return fake.NotModifiedCount() >= polls+2 })

	before := time.Now().Unix()
	fake.AddComment(shop, 1, "owner", "A change")
	after := time.Now().Unix()

	last := testkit.WaitForValue(t, func() (time.Time, bool) {
		since, _ := cursor(t, server)
		last, err := time.Parse(time.RFC3339, since.String)
		return last, err == nil && last.After(first)
	})
	// The fake gives a write the time max(last write + 1, now + 1) in seconds.
	earliest, latest := max(first.Unix()+1, before+1), max(first.Unix()+1, after+1)
	if last.Unix() < earliest || last.Unix() > latest {
		t.Errorf("the cursor moved from %v to %v, want the time of the comment", first, last)
	}
}

// The cursor rows of the Rust version have the same format.
func TestThePollContinuesFromTheCursorOfTheDatabase(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddIssue(shop, 1, "First")
	server := startServer(t, fake, t.TempDir(), `INSERT INTO sync_cursors (repository, endpoint, since, etag) VALUES ('owner/shop', 'issues', '2999-01-01T00:00:00Z', '"old"')`)

	testkit.WaitFor(t, func() bool {
		_, etag := cursor(t, server)
		return etag.String != `"old"`
	})

	// No issue changed after the cursor, so the cursor stays.
	if since, etag := cursor(t, server); since.String != "2999-01-01T00:00:00Z" || !etag.Valid {
		t.Errorf("cursor = %v, %v", since, etag)
	}
}

// A 304 for page 1 says nothing about the other pages.
func TestAnIssueListOfMoreThanOnePageGivesNoETag(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	for number := range int64(101) {
		fake.AddIssue(shop, number+1, "Issue")
	}
	server := startServer(t, fake, t.TempDir(), "")

	server.WaitForFirstPoll(t, shop)

	if since, etag := cursor(t, server); !since.Valid || etag.Valid {
		t.Errorf("cursor = %v, %v", since, etag)
	}
}

// Serial: it sets the output of the log package.
func TestPollStepLogsOnlyTheSlowSteps(t *testing.T) {
	logged := &logBuffer{}
	log.SetOutput(logged)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	now := time.Date(2026, 11, 27, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	takes := func(d time.Duration) func() error {
		return func() error {
			now = now.Add(d)
			return nil
		}
	}

	for _, step := range []struct {
		name   string
		always bool
		take   time.Duration
	}{
		{"owner/shop fast", false, 999 * time.Millisecond},
		{"owner/shop slow", false, 1234567 * time.Microsecond},
		{"owner/shop exact", false, time.Second},
		{"refresh", true, 12 * time.Millisecond},
	} {
		if err := engine.TimeStep(clock, step.name, step.always, takes(step.take)); err != nil {
			t.Fatal(err)
		}
	}

	want := []string{"poll step owner/shop slow: 1.235s", "poll step owner/shop exact: 1s", "poll step refresh: 12ms"}
	got := regexp.MustCompile(`(?m)poll step .*$`).FindAllString(logged.String(), -1)
	if !slices.Equal(got, want) {
		t.Errorf("poll step lines = %q, want %q", got, want)
	}
}

func TestPollStepGivesTheErrorOfTheStep(t *testing.T) {
	t.Parallel()
	wantErr := errors.New("read failed")

	err := engine.TimeStep(time.Now, "owner/shop changedIssues", false, func() error { return wantErr })

	if !errors.Is(err, wantErr) {
		t.Errorf("err = %v, want %v", err, wantErr)
	}
}

// Serial: it sets the output of the log package.
func TestTheFirstPollLogsTheTimeOfRefreshFixLabelsAndSyncCopy(t *testing.T) {
	logged := &logBuffer{}
	log.SetOutput(logged)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	fake := testkit.NewFakeGitHub(t)
	startServer(t, fake, t.TempDir(), "")

	testkit.WaitFor(t, func() bool { return strings.Contains(logged.String(), "poll step owner/shop syncCopy: ") })

	for _, want := range []string{"poll step refresh: ", "poll step owner/shop FixLabels: ", "poll step owner/shop syncCopy: "} {
		if !strings.Contains(logged.String(), want) {
			t.Errorf("log has no %q", want)
		}
	}
}
