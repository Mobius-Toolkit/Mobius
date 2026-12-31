package engine_test

import (
	"context"
	"database/sql"
	"net/http"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

type copiedWorkstream struct {
	Number    int64
	Title     string
	Body      string
	Autopilot bool
}

type copiedIssue struct {
	Workstream int64
	Number     int64
	Parent     int64
	State      string
	Author     string
}

// copiedBlocker is a blocker row: the blocked issue, the repository and the number of the blocker, and the Workstream of the blocker with its title.
type copiedBlocker struct {
	Issue      int64
	Repository string
	Number     int64
	Workstream sql.NullInt64
	Title      sql.NullString
}

func query[T any](t *testing.T, server *testserver.Server, scan func(*sql.Rows, *T) error, statement string, args ...any) []T {
	t.Helper()
	rows, err := server.DB.Query(statement, args...)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	found := []T{}
	for rows.Next() {
		var row T
		if err := scan(rows, &row); err != nil {
			t.Fatal(err)
		}
		found = append(found, row)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return found
}

func copiedWorkstreams(t *testing.T, server *testserver.Server) []copiedWorkstream {
	t.Helper()
	return query(t, server, func(rows *sql.Rows, w *copiedWorkstream) error {
		return rows.Scan(&w.Number, &w.Title, &w.Body, &w.Autopilot)
	}, `SELECT number, title, body, autopilot FROM workstreams
		WHERE repository = ? AND state = 'open' ORDER BY number`, shop)
}

func workstreamNumbers(t *testing.T, server *testserver.Server) []int64 {
	t.Helper()
	numbers := []int64{}
	for _, workstream := range copiedWorkstreams(t, server) {
		numbers = append(numbers, workstream.Number)
	}
	return numbers
}

// walkedIssues starts a statement with the issues of the trees in depth-first order, with the siblings in the order of number.
const walkedIssues = `WITH RECURSIVE walk(id, path) AS (
	SELECT id, printf('%010d', number) FROM issues WHERE parent IS NULL AND workstream IS NOT NULL
	UNION ALL
	SELECT i.id, walk.path || '/' || printf('%010d', i.number) FROM issues i JOIN walk ON i.parent = walk.id
) `

// copiedIssues gives the copied issues of owner/shop in the walk order of each Workstream.
func copiedIssues(t *testing.T, server *testserver.Server) []copiedIssue {
	t.Helper()
	return query(t, server, func(rows *sql.Rows, i *copiedIssue) error {
		return rows.Scan(&i.Workstream, &i.Number, &i.Parent, &i.State, &i.Author)
	}, walkedIssues+`SELECT w.number, i.number, coalesce(p.number, w.number), i.state, i.author FROM walk
		JOIN issues i ON i.id = walk.id
		JOIN workstreams w ON w.id = i.workstream
		LEFT JOIN issues p ON p.id = i.parent
		WHERE w.repository = ? ORDER BY w.number, walk.path`, shop)
}

func issueNumbers(t *testing.T, server *testserver.Server) []int64 {
	t.Helper()
	numbers := []int64{}
	for _, issue := range copiedIssues(t, server) {
		numbers = append(numbers, issue.Number)
	}
	return numbers
}

func issueStates(t *testing.T, server *testserver.Server) []string {
	t.Helper()
	states := []string{}
	for _, issue := range copiedIssues(t, server) {
		states = append(states, issue.State)
	}
	return states
}

func copiedLabels(t *testing.T, server *testserver.Server, number int64) []string {
	t.Helper()
	return query(t, server, func(rows *sql.Rows, name *string) error { return rows.Scan(name) }, `SELECT l.value FROM issues i
		JOIN workstreams w ON w.id = i.workstream, json_each(i.metadata, '$.github.labels') l
		WHERE w.repository = ? AND i.number = ? ORDER BY l.value`, shop, number)
}

func copiedBlockers(t *testing.T, server *testserver.Server) []copiedBlocker {
	t.Helper()
	return query(t, server, func(rows *sql.Rows, b *copiedBlocker) error {
		return rows.Scan(&b.Issue, &b.Repository, &b.Number, &b.Workstream, &b.Title)
	}, `SELECT i.number, bi.repository, bi.number, bw.number, bw.title FROM blockers b
		JOIN issues i ON i.id = b.issue
		JOIN workstreams w ON w.id = i.workstream
		JOIN issues bi ON bi.id = b.blocker AND bi.state = 'open'
		LEFT JOIN workstreams bw ON bw.id = bi.workstream AND bw.repository = w.repository AND bi.repository = w.repository
		WHERE w.repository = ? ORDER BY i.number, bi.repository, bi.number`, shop)
}

func copiedTitle(t *testing.T, server *testserver.Server, number int64) string {
	t.Helper()
	var title string
	if err := server.DB.QueryRow("SELECT i.title FROM issues i JOIN workstreams w ON w.id = i.workstream WHERE w.repository = ? AND i.number = ?", shop, number).Scan(&title); err != nil {
		t.Fatal(err)
	}
	return title
}

// blocker gives the blocker row of the blocker number of the issue in the Workstream with title.
func blocker(issue, number, workstream int64, title string) copiedBlocker {
	return copiedBlocker{issue, shop, number, sql.NullInt64{Int64: workstream, Valid: true}, sql.NullString{String: title, Valid: true}}
}

// startCopied starts a server with the issues of fake, and waits for the first poll, which copies the Workstreams first.
func startCopied(t *testing.T, fake *testkit.FakeGitHub) *testserver.Server {
	t.Helper()
	server := startServer(t, fake, t.TempDir(), "")
	server.WaitForFirstPoll(t, shop)
	return server
}

// startCopiedWithLead is startCopied with a Lead that answers each prompt, so no Lead start fails.
func startCopiedWithLead(t *testing.T, fake *testkit.FakeGitHub) *testserver.Server {
	t.Helper()
	dataDir := t.TempDir()
	testkit.InstallFakeAgent(t, dataDir, options+"[[prompts]]\nreply = [\"Seen\"]\n")
	server := startServerWith(t, fake, testserver.Config(t, dataDir), "")
	server.WaitForFirstPoll(t, shop)
	return server
}

// startWithTasks starts a server with the Workstream #12, its task #41, and the task #50 of #41.
func startWithTasks(t *testing.T, fake *testkit.FakeGitHub) *testserver.Server {
	t.Helper()
	fake.AddIssue(shop, 12, "Integrate loyalty plans")
	fake.AddLabel(shop, 12, "mobius:workstream", "owner")
	fake.AddIssue(shop, 41, "Add plan model")
	fake.AddSubIssue(shop, 12, 41)
	fake.AddIssue(shop, 50, "Store the price in cents")
	fake.AddSubIssue(shop, 41, 50)
	return startCopied(t, fake)
}

// waitForPoll waits for the end of the poll that read the last write of fake. The last write must change an issue of owner/shop.
func waitForPoll(t *testing.T, server *testserver.Server, fake *testkit.FakeGitHub) {
	t.Helper()
	last := fake.Now()
	testkit.WaitFor(t, func() bool {
		since, _ := cursor(t, server)
		polled, err := time.Parse(time.RFC3339, since.String)
		return err == nil && !polled.Before(last)
	})
}

// listen gives each change of the engine from now on.
func listen(t *testing.T, server *testserver.Server) <-chan engine.Change {
	t.Helper()
	changes, stop := server.Engine.Listen()
	t.Cleanup(stop)
	return changes
}

// waitForWorkstreams waits for a change of the Workstream list. The test fails after one minute.
func waitForWorkstreams(t *testing.T, changes <-chan engine.Change) {
	t.Helper()
	deadline := time.After(time.Minute)
	for {
		select {
		case change, ok := <-changes:
			if !ok {
				t.Fatal("the engine closed the listener")
			}
			if change.Workstreams {
				return
			}
		case <-deadline:
			t.Fatal("no change of the Workstream list after one minute")
		}
	}
}

// noWorkstreams fails the test when changes has a change of the Workstream list.
func noWorkstreams(t *testing.T, changes <-chan engine.Change) {
	t.Helper()
	for {
		select {
		case change, ok := <-changes:
			if !ok {
				t.Fatal("the engine closed the listener")
			}
			if change.Workstreams {
				t.Fatal("a change of the Workstream list")
			}
		default:
			return
		}
	}
}

func TestTheFullSyncCopiesTheOpenWorkstreams(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddIssue(shop, 12, "Integrate loyalty plans")
	fake.AddLabel(shop, 12, "mobius:workstream", "owner")
	fake.SetBody(shop, 12, "Brief of the plans")
	fake.AddIssue(shop, 13, "Fix the footer")
	fake.AddIssue(shop, 14, "Price rounding")
	fake.AddLabel(shop, 14, "mobius:workstream", "owner")
	fake.AddIssue(shop, 15, "Old Workstream")
	fake.AddLabel(shop, 15, "mobius:workstream", "owner")
	fake.CloseIssue(shop, 15)

	server := startCopied(t, fake)

	want := []copiedWorkstream{{12, "Integrate loyalty plans", "Brief of the plans", false}, {14, "Price rounding", "", false}}
	if got := copiedWorkstreams(t, server); !reflect.DeepEqual(got, want) {
		t.Errorf("workstreams = %+v", got)
	}
}

type copiedIssueRow struct {
	Number   int64
	Author   string
	Metadata string
}

func copiedIssueRows(t *testing.T, server *testserver.Server) []copiedIssueRow {
	t.Helper()
	return query(t, server, func(rows *sql.Rows, r *copiedIssueRow) error {
		return rows.Scan(&r.Number, &r.Author, &r.Metadata)
	}, "SELECT number, author, metadata FROM issues ORDER BY id")
}

func TestTheFirstPollAfterARestartDoesNotReadTheTreesOfTheCopiedWorkstreams(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	dataDir := t.TempDir()
	fake.AddIssue(shop, 12, "Integrate loyalty plans")
	fake.AddLabel(shop, 12, "mobius:workstream", "owner")
	fake.AddIssue(shop, 41, "Add plan model")
	fake.AddSubIssue(shop, 12, 41)
	server := startServer(t, fake, dataDir, "")
	server.WaitForFirstPoll(t, shop)
	server.Stop()
	want := copiedIssueRows(t, server)
	reads := make(chan int, 1)
	fake.AfterNextIssueListRead(shop, func() { reads <- fake.SubIssueReads(shop, 12) })
	before := fake.SubIssueReads(shop, 12)

	restarted := testserver.Start(t, dataDir, fake.URL)

	select {
	case got := <-reads:
		if got != before {
			t.Errorf("reads of the sub-issues of #12 before the first issue list read = %d, want 0", got-before)
		}
	case <-time.After(time.Minute):
		t.Fatal("no issue list read")
	}
	if got := copiedIssueRows(t, restarted); !reflect.DeepEqual(got, want) {
		t.Errorf("issues = %+v, want %+v", got, want)
	}
}

func TestANewWorkstreamGetsTheLevelOffAndTheOtherSettingsFromItsLabels(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddIssue(shop, 13, "Workstream")
	fake.AddLabel(shop, 13, "mobius:workstream", "owner")
	server := startCopied(t, fake)
	fake.AddIssue(shop, 12, "Workstream")
	fake.AddLabel(shop, 12, "mobius:autopilot", "mallory")
	fake.AddLabel(shop, 12, "mobius:auto-merge", "mallory")
	fake.AddLabel(shop, 12, "mobius:evergreen", "owner")
	fake.AddLabel(shop, 12, "mobius:skills", "owner")
	fake.AddLabel(shop, 12, "mobius:workstream", "owner")

	testkit.WaitFor(t, func() bool { return len(settingsOf(t, server, 12)) == 1 })

	got := settingsOf(t, server, 12)
	if got[0].Autopilot || got[0].AutoMerge || !got[0].Evergreen || got[0].Maintenance || !got[0].Skills {
		t.Errorf("settings of #12 = %+v", got)
	}
	testkit.WaitFor(t, func() bool { return len(workstreams(t, server)) == 2 })
	if got := workstreams(t, server)[0]; got.Number != 13 || got.Autopilot != "off" {
		t.Errorf("workstreams = %+v", workstreams(t, server))
	}
	if got := workstreams(t, server)[1]; got.Number != 12 || got.Autopilot != "off" || !got.Evergreen {
		t.Errorf("workstreams = %+v", workstreams(t, server))
	}
	testkit.WaitFor(t, func() bool {
		return fake.LabelRemovedBy(shop, 12, "mobius:autopilot", appActor) && fake.LabelRemovedBy(shop, 12, "mobius:auto-merge", appActor)
	})
	if labels := fake.Labels(shop, 12); !slices.Contains(labels, "mobius:evergreen") || slices.Contains(labels, "mobius:autopilot") || slices.Contains(labels, "mobius:auto-merge") {
		t.Errorf("labels of #12 = %v", labels)
	}
}

func TestANewWorkstreamGetsTheLevelOfTheLabelsOfATrustedUser(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddIssue(shop, 13, "Workstream")
	fake.AddLabel(shop, 13, "mobius:workstream", "owner")
	server := startCopied(t, fake)
	fake.AddIssue(shop, 12, "Workstream")
	fake.AddLabel(shop, 12, "mobius:autopilot", "owner")
	fake.AddLabel(shop, 12, "mobius:auto-merge", "owner")
	fake.AddLabel(shop, 12, "mobius:workstream", "owner")

	testkit.WaitFor(t, func() bool {
		list := workstreams(t, server)
		return len(list) == 2 && list[1].Autopilot == "start_and_merge"
	})
	waitForPoll(t, server, fake)
	waitForPolls(t, fake)
	if labels := fake.Labels(shop, 12); !slices.Contains(labels, "mobius:autopilot") || !slices.Contains(labels, "mobius:auto-merge") {
		t.Errorf("labels of #12 = %v", labels)
	}
}

func TestTheFullSyncCopiesTheNestedSubIssuesWithStateLabelsAndAuthor(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddIssue(shop, 12, "Integrate loyalty plans")
	fake.AddLabel(shop, 12, "mobius:workstream", "owner")
	fake.AddIssue(shop, 41, "Add plan model")
	fake.AddLabel(shop, 41, "mobius:question", "owner")
	fake.AddLabel(shop, 41, "bug", "owner")
	fake.AddSubIssue(shop, 12, 41)
	fake.AddIssue(shop, 50, "Store the price in cents")
	fake.AddSubIssue(shop, 41, 50)
	fake.AddIssue(shop, 42, "Let customers change plans")
	fake.CloseIssue(shop, 42)
	fake.AddSubIssue(shop, 12, 42)
	fake.AddIssue(shop, 43, "Mine the servers")
	fake.SetAuthor(shop, 43, "mallory")
	fake.AddSubIssue(shop, 12, 43)
	fake.AddIssue(shop, 51, "Task below the untrusted issue")
	fake.AddSubIssue(shop, 43, 51)

	server := startCopied(t, fake)

	want := []copiedIssue{
		{12, 41, 12, "open", "owner"},
		{12, 50, 41, "open", "owner"},
		{12, 42, 12, "closed", "owner"},
		{12, 43, 12, "open", "mallory"},
		{12, 51, 43, "open", "owner"},
	}
	if got := copiedIssues(t, server); !reflect.DeepEqual(got, want) {
		t.Errorf("issues = %+v", got)
	}
	if got := copiedLabels(t, server, 41); !slices.Equal(got, []string{"bug", "mobius:question"}) {
		t.Errorf("labels of #41 = %v", got)
	}
	if got := copiedLabels(t, server, 50); len(got) != 0 {
		t.Errorf("labels of #50 = %v", got)
	}
}

func TestTheFullSyncCopiesTheOpenBlockersWithTheWorkstreamOfEachBlocker(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddIssue(shop, 12, "Integrate loyalty plans")
	fake.AddLabel(shop, 12, "mobius:workstream", "owner")
	fake.AddIssue(shop, 13, "Billing")
	fake.AddLabel(shop, 13, "mobius:workstream", "owner")
	fake.AddIssue(shop, 41, "Add plan model")
	fake.AddSubIssue(shop, 12, 41)
	fake.AddIssue(shop, 42, "Let customers change plans")
	fake.AddSubIssue(shop, 12, 42)
	fake.AddIssue(shop, 43, "A closed blocker")
	fake.CloseIssue(shop, 43)
	fake.AddSubIssue(shop, 12, 43)
	fake.AddIssue(shop, 60, "Invoice model")
	fake.AddSubIssue(shop, 13, 60)
	fake.AddIssue(shop, 61, "An issue of no Workstream")
	fake.AddIssue("other/repo", 70, "A blocker in another repository")
	fake.AddBlockedBy(shop, 41, 42)
	fake.AddBlockedBy(shop, 41, 60)
	fake.AddBlockedBy(shop, 41, 61)
	fake.AddBlockedBy(shop, 41, 43)
	fake.AddBlockedBy(shop, 42, 60)

	server := startCopied(t, fake)

	want := []copiedBlocker{
		blocker(41, 42, 12, "Integrate loyalty plans"),
		blocker(41, 60, 13, "Billing"),
		{Repository: shop, Issue: 41, Number: 61},
		blocker(42, 60, 13, "Billing"),
	}
	if got := copiedBlockers(t, server); !reflect.DeepEqual(got, want) {
		t.Errorf("blockers = %+v", got)
	}
}

func TestTheFullSyncCopiesASubIssueOfAnotherRepositoryAsALeaf(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddIssue(shop, 12, "Integrate loyalty plans")
	fake.AddLabel(shop, 12, "mobius:workstream", "owner")
	fake.AddIssue("other/repo", 70, "A blocker in another repository")
	fake.AddIssue("other/repo", 77, "A task in another repository")
	fake.AddBlockedBy("other/repo", 77, 70)
	fake.AddIssue("other/repo", 78, "A child in another repository")
	fake.AddForeignSubIssue(shop, 12, "other/repo", 77)
	fake.AddForeignSubIssue("other/repo", 77, "other/repo", 78)
	// The different issue #77 of this repository has a child and a blocker.
	fake.AddIssue(shop, 77, "A different issue")
	fake.AddIssue(shop, 90, "Child of the different issue")
	fake.AddSubIssue(shop, 77, 90)
	fake.AddBlockedBy(shop, 77, 90)

	server := startCopied(t, fake)

	if got := copiedIssues(t, server); !reflect.DeepEqual(got, []copiedIssue{{12, 77, 12, "open", "owner"}}) {
		t.Errorf("issues = %+v", got)
	}
	var repository string
	if err := server.DB.QueryRow("SELECT repository FROM issues WHERE workstream IS NOT NULL AND number = 77").Scan(&repository); err != nil {
		t.Fatal(err)
	}
	if repository != "other/repo" {
		t.Errorf("repository = %s", repository)
	}
	if got := copiedBlockers(t, server); len(got) != 0 {
		t.Errorf("blockers = %+v", got)
	}
}

func TestTheFullSyncForgetsTheRowsOfARepositoryThatIsNotPolled(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddIssue(shop, 12, "Integrate loyalty plans")
	fake.AddLabel(shop, 12, "mobius:workstream", "owner")

	server := startServer(t, fake, t.TempDir(), `INSERT INTO workstreams (repository, number, title) VALUES ('owner/gone', 5, 'An old Workstream');
		INSERT INTO sync_cursors (repository, endpoint) VALUES ('owner/gone', 'copy_repair')`)
	server.WaitForFirstPoll(t, shop)

	if got := countRows(t, server, "SELECT count(*) FROM workstreams WHERE repository = 'owner/gone'"); got != 0 {
		t.Errorf("rows of owner/gone = %d", got)
	}
	if got := countRows(t, server, "SELECT count(*) FROM sync_cursors WHERE repository = 'owner/gone'"); got != 0 {
		t.Errorf("cursors of owner/gone = %d", got)
	}
	if got := workstreamNumbers(t, server); !slices.Equal(got, []int64{12}) {
		t.Errorf("workstreams = %v", got)
	}
}

func TestANewIssueUnderAWorkstreamIsCopiedInTheWalkOrder(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTasks(t, fake)

	fake.AddSubIssueOf(shop, 12, 42, "Let customers change plans")

	testkit.WaitFor(t, func() bool { return slices.Equal(issueNumbers(t, server), []int64{41, 50, 42}) })
}

func TestANewIssueUnderANestedTaskIsCopiedBelowItsParent(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTasks(t, fake)
	fake.AddSubIssueOf(shop, 12, 42, "Let customers change plans")
	testkit.WaitFor(t, func() bool { return slices.Equal(issueNumbers(t, server), []int64{41, 50, 42}) })

	fake.AddSubIssueOf(shop, 41, 51, "Round the price")

	testkit.WaitFor(t, func() bool { return slices.Equal(issueNumbers(t, server), []int64{41, 50, 51, 42}) })
	var parents []int64
	for _, issue := range copiedIssues(t, server) {
		parents = append(parents, issue.Parent)
	}
	if !slices.Equal(parents, []int64{12, 41, 41, 12}) {
		t.Errorf("parents = %v", parents)
	}
}

func TestANewLabelAndARemovedLabelChangeTheLabelsOfTheCopiedIssue(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTasks(t, fake)

	fake.AddLabel(shop, 41, "bug", "owner")
	fake.AddLabel(shop, 41, "enhancement", "owner")

	testkit.WaitFor(t, func() bool { return slices.Equal(copiedLabels(t, server, 41), []string{"bug", "enhancement"}) })

	fake.RemoveLabel(shop, 41, "bug", "owner")

	testkit.WaitFor(t, func() bool { return slices.Equal(copiedLabels(t, server, 41), []string{"enhancement"}) })
}

func TestAClosedIssueHasTheStateClosedInTheCopy(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTasks(t, fake)

	fake.CloseIssue(shop, 41)

	testkit.WaitFor(t, func() bool { return slices.Equal(issueStates(t, server), []string{"closed", "open"}) })
}

func TestANewTitleChangesTheCopiedIssueAndGitHubEditsDoNotOverwriteWorkstreams(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTasks(t, fake)

	fake.SetTitle(shop, 41, "Add the plan table")
	fake.SetTitleBy(shop, 12, "Integrate loyalty tiers", "mallory")
	fake.SetBodyBy(shop, 12, "Brief of the tiers", "mallory")

	testkit.WaitFor(t, func() bool { return copiedTitle(t, server, 41) == "Add the plan table" })
	waitForPoll(t, server, fake)
	testkit.WaitFor(t, func() bool { return doneChangesOfPersons(t, server) == 3 })
	if got := copiedWorkstreams(t, server); !reflect.DeepEqual(got, []copiedWorkstream{{12, "Integrate loyalty plans", "", false}}) {
		t.Errorf("workstreams = %+v", got)
	}
}

func TestANewWorkstreamIsCopiedWithItsTree(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTasks(t, fake)
	fake.AddIssue(shop, 13, "Billing")
	fake.AddSubIssueOf(shop, 13, 60, "Invoice model")

	fake.AddLabel(shop, 13, "mobius:workstream", "owner")

	testkit.WaitFor(t, func() bool { return slices.Equal(workstreamNumbers(t, server), []int64{12, 13}) })
	if got := copiedIssues(t, server)[2]; got != (copiedIssue{13, 60, 13, "open", "owner"}) {
		t.Errorf("issue = %+v", got)
	}
}

func TestTheBriefInTheTableHasNoLinkLineOfTheLeadChat(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddIssue(shop, 12, "Integrate loyalty plans")
	fake.AddLabel(shop, 12, "mobius:workstream", "owner")
	link := "[Open the Lead chat in Mobius](https://mobius.example.com/workstreams/owner/shop/12)"
	fake.SetBody(shop, 12, "Brief of the plans\n\n"+link)
	dataDir := t.TempDir()
	testkit.InstallFakeAgent(t, dataDir, options+approvalSeen+callEditBrief("Change it.", "Brief of the tiers\n\n"+link, "Tiers replaced plans.")+seenScript)
	cfg := testserver.Config(t, dataDir)
	withUIURL(cfg)
	server := startServerWith(t, fake, cfg, "")
	server.WaitForFirstPoll(t, shop)
	if got := copiedWorkstreams(t, server); !reflect.DeepEqual(got, []copiedWorkstream{{12, "Integrate loyalty plans", "Brief of the plans", false}}) {
		t.Fatalf("workstreams after the first poll = %+v", got)
	}

	run(t, server, leadSpec(t), "Change it.")
	approveNext(t, server, 1)

	if got := copiedWorkstreams(t, server); !reflect.DeepEqual(got, []copiedWorkstream{{12, "Integrate loyalty plans", "Brief of the tiers", false}}) {
		t.Errorf("workstreams after edit_workstream = %+v", got)
	}
	if _, body := fake.Issue(shop, 12); body != "Brief of the tiers\n\n"+link {
		t.Errorf("body on GitHub = %q", body)
	}
}

func TestAClosedWorkstreamGetsTheStateClosedAndKeepsItsSettingsAndItsTreeGoes(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTasks(t, fake)
	if status, body := send(t, server, http.MethodPut, "/api/workstreams/owner/shop/12/evergreen", `{"on":true}`); status != http.StatusOK {
		t.Fatalf("status = %d: %s", status, body)
	}
	testkit.WaitFor(t, func() bool {
		rows := settingsOf(t, server, 12)
		return len(rows) == 1 && rows[0].Evergreen
	})
	want := settingsOf(t, server, 12)
	listed := func() []int64 {
		rows, err := store.New(server.DB).ListCopiedWorkstreams(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		numbers := []int64{}
		for _, row := range rows {
			numbers = append(numbers, row.Number)
		}
		return numbers
	}
	if got := listed(); !slices.Equal(got, []int64{12}) {
		t.Fatalf("Workstream list = %v", got)
	}

	fake.CloseIssue(shop, 12)

	testkit.WaitFor(t, func() bool { return len(listed()) == 0 })
	var state string
	if err := server.DB.QueryRow("SELECT state FROM workstreams WHERE repository = ? AND number = 12", shop).Scan(&state); err != nil || state != "closed" {
		t.Errorf("state = %q, %v", state, err)
	}
	if got := settingsOf(t, server, 12); !slices.Equal(got, want) {
		t.Errorf("settings of #12 = %+v, want %+v", got, want)
	}
	testkit.WaitFor(t, func() bool { return len(issueNumbers(t, server)) == 0 })
}

// Even when a tree copy fails, events close or delete the Workstream row at once, and a later full copy fixes the failed tree.
func TestEventsCloseAndDeleteWhileATreeCopyFailsAndTheFullCopyRecoversTheTree(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTasks(t, fake)
	for _, number := range []int64{13, 14} {
		fake.AddIssue(shop, number, "Billing")
		fake.AddLabel(shop, number, "mobius:workstream", "owner")
	}
	testkit.WaitFor(t, func() bool { return slices.Equal(workstreamNumbers(t, server), []int64{12, 13, 14}) })
	fake.FailSubIssues(shop, 12, true)
	fake.AddSubIssueOf(shop, 12, 42, "Let customers change plans")
	waitForPoll(t, server, fake)
	fake.CloseIssue(shop, 13)
	fake.RemoveLabel(shop, 14, "mobius:workstream", "owner")

	testkit.WaitFor(t, func() bool { return slices.Equal(workstreamNumbers(t, server), []int64{12}) })
	var state string
	if err := server.DB.QueryRow("SELECT state FROM workstreams WHERE repository = ? AND number = 13", shop).Scan(&state); err != nil || state != "closed" {
		t.Errorf("state of #13 = %q, %v", state, err)
	}
	if got := settingsOf(t, server, 14); len(got) != 0 {
		t.Errorf("rows of workstreams for #14 = %+v", got)
	}
	if got := issueNumbers(t, server); !slices.Equal(got, []int64{41, 50}) {
		t.Fatalf("copied issues before recovery = %v", got)
	}

	fake.FailSubIssues(shop, 12, false)

	testkit.WaitFor(t, func() bool { return slices.Equal(issueNumbers(t, server), []int64{41, 50, 42}) })
}

func TestAClosedWorkstreamIsRemovedWithItsTree(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTasks(t, fake)

	fake.CloseIssue(shop, 12)

	testkit.WaitFor(t, func() bool { return len(workstreamNumbers(t, server)) == 0 })
	testkit.WaitFor(t, func() bool { return len(issueNumbers(t, server)) == 0 })
	if got := copiedLabels(t, server, 41); len(got) != 0 {
		t.Errorf("labels = %v", got)
	}
}

func TestAWorkstreamThatLosesTheLabelIsRemovedWithItsTree(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTasks(t, fake)
	fake.AddLabel(shop, 41, "bug", "owner")
	testkit.WaitFor(t, func() bool { return slices.Equal(copiedLabels(t, server, 41), []string{"bug"}) })

	fake.RemoveLabel(shop, 12, "mobius:workstream", "owner")

	testkit.WaitFor(t, func() bool { return len(workstreamNumbers(t, server)) == 0 })
	if got := settingsOf(t, server, 12); len(got) != 0 {
		t.Errorf("rows of workstreams for #12 = %+v", got)
	}
	if got := issueNumbers(t, server); len(got) != 0 {
		t.Errorf("issues = %v", got)
	}
	if got := copiedLabels(t, server, 41); len(got) != 0 {
		t.Errorf("labels = %v", got)
	}
}

func TestTheLevelStaysAfterTheLabelWritesOfTheAppAndTheNextPoll(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTasks(t, fake)

	setWorkstreamAutopilot(t, server, "start_and_merge")

	testkit.WaitFor(t, func() bool {
		return fake.LabelAddedBy(shop, 12, "mobius:autopilot", testkit.AppSlug+"[bot]") && fake.LabelAddedBy(shop, 12, "mobius:auto-merge", testkit.AppSlug+"[bot]")
	})
	waitForPoll(t, server, fake)
	waitForPolls(t, fake)
	if got := workstreams(t, server)[0].Autopilot; got != "start_and_merge" {
		t.Errorf("level = %s", got)
	}
}

func TestALabelOfAPersonWhoIsNotATrustedUserDoesNotChangeTheLevel(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTasks(t, fake)

	fake.AddLabel(shop, 12, "mobius:autopilot", "mallory")
	fake.AddLabel(shop, 12, "mobius:auto-merge", "mallory")

	testkit.WaitFor(t, func() bool {
		return fake.LabelRemovedBy(shop, 12, "mobius:autopilot", appActor) && fake.LabelRemovedBy(shop, 12, "mobius:auto-merge", appActor)
	})
	waitForPoll(t, server, fake)
	if got := workstreams(t, server)[0].Autopilot; got != "off" {
		t.Errorf("level = %s", got)
	}
}

func TestAChangeOfALocalIssueDoesNotChangeTheForeignRowWithTheSameNumber(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddIssue(shop, 12, "Integrate loyalty plans")
	fake.AddLabel(shop, 12, "mobius:workstream", "owner")
	fake.AddIssue("other/repo", 77, "A task in another repository")
	fake.AddForeignSubIssue(shop, 12, "other/repo", 77)
	fake.AddIssue(shop, 77, "A different issue")
	server := startCopied(t, fake)

	fake.SetTitle(shop, 77, "A renamed issue")

	waitForPoll(t, server, fake)
	if got := copiedTitle(t, server, 77); got != "A task in another repository" {
		t.Errorf("title = %q", got)
	}
}

func TestATaskThatGetsTheWorkstreamLabelBecomesALeafOfItsWorkstream(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTasks(t, fake)

	fake.AddLabel(shop, 41, "mobius:workstream", "owner")

	testkit.WaitFor(t, func() bool { return slices.Equal(workstreamNumbers(t, server), []int64{12, 41}) })
	testkit.WaitFor(t, func() bool { return slices.Equal(issueNumbers(t, server), []int64{50}) })
	if got := copiedIssues(t, server); got[0].Workstream != 41 {
		t.Errorf("issues = %+v", got)
	}
}

func TestATaskThatLosesTheWorkstreamLabelGetsItsTreeBackInItsWorkstream(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddIssue(shop, 12, "Integrate loyalty plans")
	fake.AddLabel(shop, 12, "mobius:workstream", "owner")
	fake.AddIssue(shop, 41, "Add plan model")
	fake.AddLabel(shop, 41, "mobius:workstream", "owner")
	fake.AddSubIssue(shop, 12, 41)
	fake.AddIssue(shop, 50, "Store the price in cents")
	fake.AddSubIssue(shop, 41, 50)
	server := startCopied(t, fake)
	if got := workstreamNumbers(t, server); !slices.Equal(got, []int64{12, 41}) {
		t.Fatalf("workstreams = %v", got)
	}

	fake.RemoveLabel(shop, 41, "mobius:workstream", "owner")

	testkit.WaitFor(t, func() bool { return slices.Equal(workstreamNumbers(t, server), []int64{12}) })
	testkit.WaitFor(t, func() bool { return slices.Equal(issueNumbers(t, server), []int64{41, 50}) })
	want := []copiedIssue{{12, 41, 12, "open", "owner"}, {12, 50, 41, "open", "owner"}}
	if got := copiedIssues(t, server); !reflect.DeepEqual(got, want) {
		t.Errorf("issues = %+v", got)
	}
}

func TestAClosedIssueOfAnotherRepositoryHasTheStateClosedInTheCopy(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddRepository("other/repo")
	fake.AddIssue(shop, 12, "Integrate loyalty plans")
	fake.AddLabel(shop, 12, "mobius:workstream", "owner")
	fake.AddIssue("other/repo", 77, "A task in another repository")
	fake.AddForeignSubIssue(shop, 12, "other/repo", 77)
	server := startCopied(t, fake)
	server.WaitForFirstPoll(t, "other/repo")

	fake.CloseIssue("other/repo", 77)

	testkit.WaitFor(t, func() bool { return slices.Equal(issueStates(t, server), []string{"closed"}) })
}

func TestAPollWithNoChangeInTheCopySendsNoWorkstreamsChange(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTasks(t, fake)
	changes := listen(t, server)

	fake.AddIssue(shop, 13, "Fix the footer")
	fake.AddComment(shop, 50, "owner", "A comment changes no copied value.")

	waitForPoll(t, server, fake)
	noWorkstreams(t, changes)
}

func TestAChangeInTheCopySendsAWorkstreamsChange(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTasks(t, fake)
	changes := listen(t, server)

	fake.SetTitle(shop, 41, "Add the plan table")

	waitForWorkstreams(t, changes)
	if got := copiedTitle(t, server, 41); got != "Add the plan table" {
		t.Errorf("title = %q", got)
	}
}

func TestAFailedUpdateOfTheCopyDoesNotRepeatTheEventsOfThePoll(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTasks(t, fake)
	fake.AddIssue(shop, 13, "Billing")
	fake.FailSubIssues(shop, 12, true)

	fake.AddLabel(shop, 13, "mobius:workstream", "owner")
	fake.AddSubIssueOf(shop, 12, 42, "Let customers change plans")

	creations := func() int { return len(eventsOfKind(t, server, "creation", 13)) }
	testkit.WaitFor(t, func() bool { return creations() > 0 })
	waitForPoll(t, server, fake)
	waitForPolls(t, fake)
	if got := creations(); got != 1 {
		t.Errorf("creation events of the new Workstream = %d", got)
	}
}

// After a failed update, the next polls copy the repository again until the copy works.
func TestARepositoryWithAFailedUpdateGetsAFullCopyThatSendsAWorkstreamsChange(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTasks(t, fake)
	fake.FailSubIssues(shop, 12, true)
	fake.AddSubIssueOf(shop, 12, 42, "Let customers change plans")
	waitForPoll(t, server, fake)
	changes := listen(t, server)

	fake.FailSubIssues(shop, 12, false)

	waitForWorkstreams(t, changes)
	if got := issueNumbers(t, server); !slices.Equal(got, []int64{41, 50, 42}) {
		t.Errorf("issues = %v", got)
	}
}

type workstreamSettings struct {
	ID          int64
	Autopilot   bool
	AutoMerge   bool
	Evergreen   bool
	Maintenance bool
	Skills      bool
}

func settingsOf(t *testing.T, server *testserver.Server, number int64) []workstreamSettings {
	t.Helper()
	return query(t, server, func(rows *sql.Rows, s *workstreamSettings) error {
		return rows.Scan(&s.ID, &s.Autopilot, &s.AutoMerge, &s.Evergreen, &s.Maintenance, &s.Skills)
	}, "SELECT id, autopilot, auto_merge, evergreen, maintenance, skills FROM workstreams WHERE repository = ? AND number = ?", shop, number)
}

func TestAFullCopyAgainKeepsTheRowsOfWorkstreamsAndTheirSettings(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTasks(t, fake)
	setWorkstreamAutopilot(t, server, "start")
	if status, body := send(t, server, http.MethodPut, "/api/workstreams/owner/shop/12/evergreen", `{"on":true}`); status != http.StatusOK {
		t.Fatalf("status = %d: %s", status, body)
	}
	testkit.WaitFor(t, func() bool {
		rows := settingsOf(t, server, 12)
		return len(rows) == 1 && rows[0].Autopilot && rows[0].Evergreen
	})
	fake.AddIssue(shop, 13, "Billing")
	fake.AddLabel(shop, 13, "mobius:workstream", "owner")
	fake.AddLabel(shop, 13, "mobius:maintenance", "owner")
	testkit.WaitFor(t, func() bool { return slices.Equal(workstreamNumbers(t, server), []int64{12, 13}) })
	want := [][]workstreamSettings{settingsOf(t, server, 12), settingsOf(t, server, 13)}
	fake.FailSubIssues(shop, 12, true)
	fake.AddSubIssueOf(shop, 12, 42, "Let customers change plans")
	waitForPoll(t, server, fake)
	changes := listen(t, server)

	fake.FailSubIssues(shop, 12, false)

	waitForWorkstreams(t, changes)
	if got := issueNumbers(t, server); !slices.Equal(got, []int64{41, 50, 42}) {
		t.Fatalf("issues = %v", got)
	}
	for i, number := range []int64{12, 13} {
		if got := settingsOf(t, server, number); !slices.Equal(got, want[i]) {
			t.Errorf("settings of #%d = %+v, want %+v", number, got, want[i])
		}
	}
}

func TestAFullCopySkipsAnOpenRowWhoseIssueDoesNotExistOnGitHub(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddIssue(shop, 12, "Integrate loyalty plans")
	fake.AddLabel(shop, 12, "mobius:workstream", "owner")
	fake.AddIssue(shop, 41, "Add plan model")
	fake.AddSubIssue(shop, 12, 41)
	server := startServer(t, fake, t.TempDir(), `
		INSERT INTO sync_cursors (repository, endpoint, since, etag) VALUES ('owner/shop', 'issues', '2999-01-01T00:00:00Z', '"old"');
		INSERT INTO workstreams (repository, number, title, body, state, created_at) VALUES
			('owner/shop', 10, 'Gone Workstream', '', 'open', '2026-01-01T00:00:00Z'),
			('owner/shop', 12, 'Integrate loyalty plans', '', 'open', '2026-01-01T00:00:00Z');
	`)
	server.WaitForFirstPoll(t, shop)

	testkit.WaitFor(t, func() bool { return slices.Equal(issueNumbers(t, server), []int64{41}) })

	fake.AddSubIssueOf(shop, 12, 42, "Let customers change plans")
	testkit.WaitFor(t, func() bool { return slices.Equal(issueNumbers(t, server), []int64{41, 42}) })
}

func TestTheCloseOfAWorkstreamKeepsItsRowOfWorkstreamsAndLeavesTheAutopilotList(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTasks(t, fake)
	setWorkstreamAutopilot(t, server, "start")
	testkit.WaitFor(t, func() bool { return copiedWorkstreams(t, server)[0].Autopilot })
	listed := func() []int64 {
		numbers, err := store.New(server.DB).ListAutopilotWorkstreams(t.Context(), shop)
		if err != nil {
			t.Fatal(err)
		}
		return numbers
	}
	if got := listed(); !slices.Equal(got, []int64{12}) {
		t.Fatalf("Autopilot Workstreams = %v", got)
	}

	fake.CloseIssue(shop, 12)

	testkit.WaitFor(t, func() bool { return len(workstreamNumbers(t, server)) == 0 })
	if got := listed(); len(got) != 0 {
		t.Errorf("Autopilot Workstreams = %v", got)
	}
	if got := settingsOf(t, server, 12); len(got) != 1 {
		t.Errorf("rows of workstreams for #12 = %+v", got)
	}
}

func TestAClosedBlockerIsRemovedFromTheCopy(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithBlocker(t, fake)
	if got := copiedBlockers(t, server); len(got) != 1 {
		t.Fatalf("blockers = %+v", got)
	}

	fake.CloseIssue(shop, 60)

	testkit.WaitFor(t, func() bool { return len(copiedBlockers(t, server)) == 0 })
}

func TestANewTitleOfAWorkstreamChangesTheTitleInTheBlockersOfTheCopy(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithBlocker(t, fake)

	fake.SetTitle(shop, 13, "Invoices")

	testkit.WaitFor(t, func() bool {
		return reflect.DeepEqual(copiedBlockers(t, server), []copiedBlocker{blocker(42, 60, 13, "Invoices")})
	})
}

func TestASubIssueAddedToAnOpenNodeIsCopied(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddIssue(shop, 60, "Invoice model")
	server := startWithTasks(t, fake)

	fake.AddSubIssue(shop, 41, 60)

	testkit.WaitFor(t, func() bool { return slices.Equal(issueNumbers(t, server), []int64{41, 50, 60}) })
}

func TestAnIssueThatAPollSawBeforeItsParentLinkIsCopied(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTasks(t, fake)
	fake.AddIssue(shop, 60, "Invoice model")
	waitForPoll(t, server, fake)

	fake.AddSubIssue(shop, 41, 60)

	testkit.WaitFor(t, func() bool { return slices.Equal(issueNumbers(t, server), []int64{41, 50, 60}) })
}

func TestARemovedSubIssueIsRemovedFromTheCopy(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTasks(t, fake)

	fake.RemoveSubIssue(shop, 41, 50)

	testkit.WaitFor(t, func() bool { return slices.Equal(issueNumbers(t, server), []int64{41}) })
}

func TestABlockerThatIsAddedIsCopied(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddIssue(shop, 60, "Invoice model")
	server := startWithTasks(t, fake)

	fake.AddBlockedBy(shop, 50, 60)

	testkit.WaitFor(t, func() bool {
		return reflect.DeepEqual(copiedBlockers(t, server), []copiedBlocker{{Repository: shop, Issue: 50, Number: 60}})
	})
}

func TestABlockerThatIsRemovedIsRemovedFromTheCopy(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithBlocker(t, fake)

	fake.RemoveBlockedBy(shop, 42, 60)

	testkit.WaitFor(t, func() bool { return len(copiedBlockers(t, server)) == 0 })
}

func TestAClosedBlockerThatOpensAgainIsCopied(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithBlocker(t, fake)
	fake.CloseIssue(shop, 60)
	testkit.WaitFor(t, func() bool { return len(copiedBlockers(t, server)) == 0 })

	fake.ReopenIssue(shop, 60)

	testkit.WaitFor(t, func() bool {
		return reflect.DeepEqual(copiedBlockers(t, server), []copiedBlocker{blocker(42, 60, 13, "Billing")})
	})
}

func TestAPollWithNoChangeInTheSubIssuesAndTheBlockersSendsNoWorkstreamsChange(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithBlocker(t, fake)
	changes := listen(t, server)

	waitForPolls(t, fake)

	noWorkstreams(t, changes)
}

// startWithBlocker starts a server where the task #42 of the Workstream #12 has the blocker #60 of the Workstream #13.
func startWithBlocker(t *testing.T, fake *testkit.FakeGitHub) *testserver.Server {
	t.Helper()
	fake.AddIssue(shop, 12, "Integrate loyalty plans")
	fake.AddLabel(shop, 12, "mobius:workstream", "owner")
	fake.AddIssue(shop, 13, "Billing")
	fake.AddLabel(shop, 13, "mobius:workstream", "owner")
	fake.AddIssue(shop, 42, "Let customers change plans")
	fake.AddSubIssue(shop, 12, 42)
	fake.AddIssue(shop, 60, "Invoice model")
	fake.AddSubIssue(shop, 13, 60)
	fake.AddBlockedBy(shop, 42, 60)
	return startCopied(t, fake)
}

// startWithBlockerBelowATask starts a server where the task #60 of the Workstream #20 has the blocker #50, and #50
// is below the task #41 of the Workstream #12.
func startWithBlockerBelowATask(t *testing.T, fake *testkit.FakeGitHub) *testserver.Server {
	t.Helper()
	fake.AddIssue(shop, 12, "Integrate loyalty plans")
	fake.AddLabel(shop, 12, "mobius:workstream", "owner")
	fake.AddIssue(shop, 41, "Add plan model")
	fake.AddSubIssue(shop, 12, 41)
	fake.AddIssue(shop, 50, "Store the price in cents")
	fake.AddSubIssue(shop, 41, 50)
	fake.AddIssue(shop, 20, "Billing")
	fake.AddLabel(shop, 20, "mobius:workstream", "owner")
	fake.AddIssue(shop, 60, "Invoice model")
	fake.AddSubIssue(shop, 20, 60)
	fake.AddBlockedBy(shop, 60, 50)
	return startCopied(t, fake)
}

func TestATaskThatGetsTheWorkstreamLabelChangesTheWorkstreamOfABlockerInAnotherTree(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithBlockerBelowATask(t, fake)
	if got, want := copiedBlockers(t, server), []copiedBlocker{blocker(60, 50, 12, "Integrate loyalty plans")}; !reflect.DeepEqual(got, want) {
		t.Fatalf("blockers = %+v", got)
	}

	fake.AddLabel(shop, 41, "mobius:workstream", "owner")

	testkit.WaitFor(t, func() bool {
		return reflect.DeepEqual(copiedBlockers(t, server), []copiedBlocker{blocker(60, 50, 41, "Add plan model")})
	})
}

func TestATaskThatLosesTheWorkstreamLabelChangesTheWorkstreamOfABlockerInAnotherTree(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithBlockerBelowATask(t, fake)
	fake.AddLabel(shop, 41, "mobius:workstream", "owner")
	testkit.WaitFor(t, func() bool {
		return reflect.DeepEqual(copiedBlockers(t, server), []copiedBlocker{blocker(60, 50, 41, "Add plan model")})
	})

	fake.RemoveLabel(shop, 41, "mobius:workstream", "owner")

	testkit.WaitFor(t, func() bool {
		return reflect.DeepEqual(copiedBlockers(t, server), []copiedBlocker{blocker(60, 50, 12, "Integrate loyalty plans")})
	})
}

// The poll reads the issue page first and the events later, so a removal between the two reads gives the page with the
// label and the event of the removal.
func TestARemovalAfterThePageReadChangesTheWorkstreamOfABlockerInAnotherTree(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithBlockerBelowATask(t, fake)
	fake.AddLabel(shop, 41, "mobius:workstream", "owner")
	testkit.WaitFor(t, func() bool { return slices.Contains(workstreamNumbers(t, server), 41) })
	fake.AfterNextIssueListRead(shop, func() { fake.RemoveLabel(shop, 41, "mobius:workstream", "owner") })

	testkit.WaitFor(t, func() bool { return !slices.Contains(workstreamNumbers(t, server), 41) })
	waitForPolls(t, fake)
	testkit.WaitFor(t, func() bool {
		return reflect.DeepEqual(copiedBlockers(t, server), []copiedBlocker{blocker(60, 50, 12, "Integrate loyalty plans")})
	})
}

// The poll copies the tree of #20 when it reads the label of #41, and it adds the Workstream #41 later. A removal between
// the two steps gives a label event with no Workstream to add, and then an event of the removal with no row.
func TestARemovalBeforeTheAddOfTheWorkstreamChangesTheWorkstreamOfABlockerInAnotherTree(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithBlockerBelowATask(t, fake)
	titleReads := func() int {
		count := 0
		for _, request := range fake.Requests() {
			if request.Method == http.MethodGet && request.Path == "/repos/"+shop+"/issues/41" {
				count++
			}
		}
		return count
	}
	before := titleReads()
	// The tree copy of #20 holds at the read of the title of the Workstream #41, after it read the label of #41.
	release := fake.HoldNextOf("GET /repos/{owner}/{repo}/issues/{number}", "/repos/"+shop+"/issues/41")
	fake.AddLabel(shop, 41, "mobius:workstream", "owner")
	testkit.WaitFor(t, func() bool { return titleReads() > before })

	fake.RemoveLabel(shop, 41, "mobius:workstream", "owner")
	release()

	// The blocker has the Workstream #12 before the label, so the wait for the end of the add comes first.
	testkit.WaitFor(t, func() bool { return incomingChanges(t, server, "done") == 1 })
	waitForPolls(t, fake)
	testkit.WaitFor(t, func() bool {
		return reflect.DeepEqual(copiedBlockers(t, server), []copiedBlocker{blocker(60, 50, 12, "Integrate loyalty plans")})
	})
	if slices.Contains(workstreamNumbers(t, server), 41) {
		t.Errorf("workstreams = %v", workstreamNumbers(t, server))
	}
}

func TestAnAddOfTheLabelByAPersonWhoIsNotTrustedKeepsTheWorkstreamOfABlockerInAnotherTree(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithBlockerBelowATask(t, fake)

	fake.AddLabel(shop, 41, "mobius:workstream", "mallory")

	testkit.WaitFor(t, func() bool { return fake.LabelRemovedBy(shop, 41, "mobius:workstream", testkit.AppSlug+"[bot]") })
	testkit.WaitFor(t, func() bool { return doneChangesOfPersons(t, server) == 1 && ownWrites(t, server) == 0 })
	waitForPolls(t, fake)
	testkit.WaitFor(t, func() bool {
		return reflect.DeepEqual(copiedBlockers(t, server), []copiedBlocker{blocker(60, 50, 12, "Integrate loyalty plans")})
	})
}

func TestANewWorkstreamChangesTheWorkstreamOfABlockerInAnotherTree(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddIssue(shop, 41, "Add plan model")
	fake.AddIssue(shop, 50, "Store the price in cents")
	fake.AddSubIssue(shop, 41, 50)
	fake.AddIssue(shop, 20, "Billing")
	fake.AddLabel(shop, 20, "mobius:workstream", "owner")
	fake.AddIssue(shop, 60, "Invoice model")
	fake.AddSubIssue(shop, 20, 60)
	fake.AddBlockedBy(shop, 60, 50)
	server := startCopied(t, fake)
	if got := copiedBlockers(t, server); !reflect.DeepEqual(got, []copiedBlocker{{Repository: shop, Issue: 60, Number: 50}}) {
		t.Fatalf("blockers = %+v", got)
	}

	fake.AddLabel(shop, 41, "mobius:workstream", "owner")

	testkit.WaitFor(t, func() bool {
		return reflect.DeepEqual(copiedBlockers(t, server), []copiedBlocker{blocker(60, 50, 41, "Add plan model")})
	})
}

// addBlockerInAnotherRepository adds the task #42 of the Workstream #12 with the blocker #70 of other/repo.
func addBlockerInAnotherRepository(fake *testkit.FakeGitHub) {
	fake.AddIssue(shop, 12, "Integrate loyalty plans")
	fake.AddLabel(shop, 12, "mobius:workstream", "owner")
	fake.AddIssue(shop, 42, "Let customers change plans")
	fake.AddSubIssue(shop, 12, 42)
	fake.AddIssue(shop, 70, "A different issue with the same number")
	fake.AddIssue("other/repo", 70, "A blocker in another repository")
	fake.AddForeignBlockedBy(shop, 42, "other/repo", 70)
}

func TestTheCopyAndListTasksShowAnOpenBlockerInAnotherRepository(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	addBlockerInAnotherRepository(fake)
	fake.AddIssue(shop, 43, "Add the invoice model")
	fake.AddSubIssue(shop, 12, 43)
	fake.AddIssue(shop, 44, "Add the plan model")
	fake.AddSubIssue(shop, 12, 44)
	fake.AddBlockedBy(shop, 44, 43)
	server := startCopied(t, fake)

	if got, want := copiedBlockers(t, server), []copiedBlocker{{Issue: 42, Repository: "other/repo", Number: 70}, blocker(44, 43, 12, "Integrate loyalty plans")}; !reflect.DeepEqual(got, want) {
		t.Errorf("blockers = %+v", got)
	}
	other := "other/repo"
	want := []taskLine{
		{Number: 42, Title: "Let customers change plans", State: "open", URL: "https://github.com/owner/shop/issues/42", BlockedBy: []taskBlocker{{Number: 70, Repository: &other}}},
		line(43, "Add the invoice model", "open", 0),
		{Number: 44, Title: "Add the plan model", State: "open", URL: "https://github.com/owner/shop/issues/44", BlockedBy: []taskBlocker{{Number: 43}}},
	}
	waitForTasks(t, server, want)
}

func TestAClosedBlockerInAnotherRepositoryIsRemovedFromTheCopy(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	addBlockerInAnotherRepository(fake)
	server := startCopied(t, fake)

	fake.CloseIssue("other/repo", 70)

	testkit.WaitFor(t, func() bool { return len(copiedBlockers(t, server)) == 0 })
}

func TestAPollWithNoChangeAndABlockerInAnotherRepositorySendsNoWorkstreamsChange(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	addBlockerInAnotherRepository(fake)
	server := startCopied(t, fake)
	changes := listen(t, server)

	waitForPolls(t, fake)

	noWorkstreams(t, changes)
}

type copiedChild struct {
	Number           int64
	Parent           int64
	ParentRepository string
	Repository       string
}

// copiedChildren gives the copied issues of owner/shop with their parents and repositories in the walk order of the Workstream #12.
func copiedChildren(t *testing.T, server *testserver.Server) []copiedChild {
	t.Helper()
	return query(t, server, func(rows *sql.Rows, c *copiedChild) error {
		return rows.Scan(&c.Number, &c.Parent, &c.ParentRepository, &c.Repository)
	}, walkedIssues+`SELECT i.number, coalesce(p.number, w.number), coalesce(p.repository, w.repository), i.repository FROM walk
		JOIN issues i ON i.id = walk.id
		JOIN workstreams w ON w.id = i.workstream
		LEFT JOIN issues p ON p.id = i.parent
		WHERE w.repository = ? AND w.number = 12 ORDER BY walk.path`, shop)
}

// startWithTaskInAnotherRepository starts a server where the Workstream #12 has the task #77 of other/repo. The task has
// the sub-issue #78 and the blocker #70, both in other/repo.
func startWithTaskInAnotherRepository(t *testing.T, fake *testkit.FakeGitHub) *testserver.Server {
	t.Helper()
	fake.AddRepository("other/repo")
	fake.AddIssue(shop, 12, "Integrate loyalty plans")
	fake.AddLabel(shop, 12, "mobius:workstream", "owner")
	fake.AddIssue("other/repo", 70, "A blocker in another repository")
	fake.AddIssue("other/repo", 77, "A task in another repository")
	fake.AddBlockedBy("other/repo", 77, 70)
	fake.AddIssue("other/repo", 78, "A child in another repository")
	fake.AddForeignSubIssue(shop, 12, "other/repo", 77)
	fake.AddSubIssue("other/repo", 77, 78)
	server := startCopied(t, fake)
	server.WaitForFirstPoll(t, "other/repo")
	return server
}

func TestTheFullSyncCopiesTheBlockersAndTheSubIssuesOfASubIssueOfAnotherRepository(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTaskInAnotherRepository(t, fake)

	want := []copiedChild{{77, 12, shop, "other/repo"}, {78, 77, "other/repo", "other/repo"}}
	if got := copiedChildren(t, server); !reflect.DeepEqual(got, want) {
		t.Errorf("issues = %+v, want %+v", got, want)
	}
	if got, want := copiedBlockers(t, server), []copiedBlocker{{Issue: 77, Repository: "other/repo", Number: 70}}; !reflect.DeepEqual(got, want) {
		t.Errorf("blockers = %+v, want %+v", got, want)
	}
	other := "other/repo"
	waitForTasks(t, server, []taskLine{
		{Number: 77, Title: "A task in another repository", State: "open", URL: "https://github.com/other/repo/issues/77", OtherRepository: true, BlockedBy: []taskBlocker{{Number: 70, Repository: &other}}},
		{Number: 78, Title: "A child in another repository", State: "open", URL: "https://github.com/other/repo/issues/78", Depth: 1, OtherRepository: true, BlockedBy: []taskBlocker{}},
	})
}

func TestTheSubIssuesOfTwoIssuesWithTheSameNumberInTwoRepositoriesStayBelowTheirOwnParent(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddRepository("other/repo")
	fake.AddIssue(shop, 12, "Integrate loyalty plans")
	fake.AddLabel(shop, 12, "mobius:workstream", "owner")
	fake.AddIssue(shop, 5, "Task of this repository")
	fake.AddIssue(shop, 6, "Child of this repository")
	fake.AddSubIssue(shop, 12, 5)
	fake.AddSubIssue(shop, 5, 6)
	fake.AddIssue("other/repo", 5, "Task of another repository")
	fake.AddIssue("other/repo", 7, "Child of another repository")
	fake.AddForeignSubIssue(shop, 12, "other/repo", 5)
	fake.AddSubIssue("other/repo", 5, 7)

	server := startCopied(t, fake)

	foreign := func(number, depth int64, title string) taskLine {
		return taskLine{Number: number, Title: title, State: "open", URL: "https://github.com/other/repo/issues/" + itoa(number), Depth: depth, OtherRepository: true, BlockedBy: []taskBlocker{}}
	}
	waitForTasks(t, server, []taskLine{
		line(5, "Task of this repository", "open", 0),
		line(6, "Child of this repository", "open", 1),
		foreign(5, 0, "Task of another repository"),
		foreign(7, 1, "Child of another repository"),
	})
}

func TestASubIssueThatIsAddedBelowASubIssueOfAnotherRepositoryIsCopied(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTaskInAnotherRepository(t, fake)
	fake.AddIssue("other/repo", 79, "A new child in another repository")

	fake.AddSubIssue("other/repo", 77, 79)

	testkit.WaitFor(t, func() bool { return slices.Equal(issueNumbers(t, server), []int64{77, 78, 79}) })
}

func TestABlockerThatIsAddedToASubIssueOfAnotherRepositoryIsCopied(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTaskInAnotherRepository(t, fake)
	fake.AddIssue("other/repo", 71, "A new blocker in another repository")

	fake.AddBlockedBy("other/repo", 78, 71)

	testkit.WaitFor(t, func() bool {
		return reflect.DeepEqual(copiedBlockers(t, server), []copiedBlocker{
			{Issue: 77, Repository: "other/repo", Number: 70},
			{Issue: 78, Repository: "other/repo", Number: 71},
		})
	})
}

func TestANewLabelAndANewTitleOfASubIssueOfAnotherRepositoryChangeTheCopy(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTaskInAnotherRepository(t, fake)

	fake.AddLabel("other/repo", 77, "enhancement", "owner")
	fake.SetTitle("other/repo", 77, "A renamed task")

	testkit.WaitFor(t, func() bool {
		return copiedTitle(t, server, 77) == "A renamed task" && slices.Equal(copiedLabels(t, server, 77), []string{"enhancement"})
	})
}

func TestALabelChangeAfterTheReadOfGitHubKeepsTheNewLabelInTheCopiedRow(t *testing.T) {
	t.Parallel()
	for name, write := range map[string]func(*engine.Engine, context.Context, func()) error{
		"the write of a tree": func(e *engine.Engine, ctx context.Context, between func()) error {
			return e.WriteTreeReadBefore(ctx, shop, 41, between)
		},
		"the update of an issue": func(e *engine.Engine, ctx context.Context, between func()) error {
			return e.UpdateCopiedIssueReadBefore(ctx, shop, 41, between)
		},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			fake := testkit.NewFakeGitHub(t)
			server := startWithTasks(t, fake)
			// GitHub also has the label, so a later poll agrees with the row.
			change := func() {
				fake.AddLabel(shop, 41, "enhancement", "owner")
				if err := server.Engine.ChangeCopiedLabels(t.Context(), shop, 41, []string{"enhancement"}, nil); err != nil {
					t.Error(err)
				}
			}

			if err := write(server.Engine, t.Context(), change); err != nil {
				t.Fatal(err)
			}

			if got := copiedLabels(t, server, 41); !slices.Contains(got, "enhancement") {
				t.Errorf("labels of #41 = %v", got)
			}
		})
	}
}
