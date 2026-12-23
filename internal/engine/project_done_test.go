package engine_test

import (
	"slices"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

type projectDoneEvent struct {
	Issue   int64
	Payload string
}

func projectDoneEvents(t *testing.T, server *testserver.Server) []projectDoneEvent {
	t.Helper()
	rows, err := server.DB.Query("SELECT issue, payload FROM lead_events WHERE repository = ? AND workstream = 12 AND kind = 'project_done' ORDER BY id", shop)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var events []projectDoneEvent
	for rows.Next() {
		var event projectDoneEvent
		if err := rows.Scan(&event.Issue, &event.Payload); err != nil {
			t.Fatal(err)
		}
		events = append(events, event)
	}
	return events
}

func waitForProjectDoneEvents(t *testing.T, server *testserver.Server, count int) []projectDoneEvent {
	t.Helper()
	return testkit.WaitForValue(t, func() ([]projectDoneEvent, bool) {
		events := projectDoneEvents(t, server)
		return events, len(events) == count
	})
}

func waitForIssueState(t *testing.T, server *testserver.Server, number int64, state string) {
	t.Helper()
	testkit.WaitFor(t, func() bool {
		return countRows(t, server, "SELECT count(*) FROM issues WHERE repository = ? AND number = ? AND state = ?", shop, number, state) == 1
	})
}

// addProjectWithSubIssues adds the Project number below the Workstream owner/shop#12, and its sub-issues, and waits
// until the local copy has them.
func addProjectWithSubIssues(t *testing.T, server *testserver.Server, fake *testkit.FakeGitHub, number int64, title string, subIssues map[int64]string) {
	t.Helper()
	addCopiedProject(t, server, fake, number, title)
	for sub, subTitle := range subIssues {
		fake.AddIssue(shop, sub, subTitle)
		fake.AddSubIssue(shop, number, sub)
	}
	testkit.WaitFor(t, func() bool {
		return countRows(t, server, "SELECT count(*) FROM issues WHERE repository = ? AND parent = (SELECT id FROM issues WHERE repository = ? AND number = ?)", shop, shop, number) == len(subIssues)
	})
}

func TestTheCloseOfTheLastOpenSubIssueOfAProjectAddsOneProjectDoneEventAndAReopenAndCloseAddsAnother(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, "")
	addProjectWithSubIssues(t, server, fake, 41, "Stats display", map[int64]string{42: "Show the counters", 43: "Show the chart"})

	fake.CloseIssue(shop, 42)
	waitForIssueState(t, server, 42, "closed")
	waitForPolls(t, fake)
	if events := projectDoneEvents(t, server); len(events) != 0 {
		t.Fatalf("events after the first close = %+v", events)
	}

	fake.CloseIssue(shop, 43)
	waitForIssueState(t, server, 43, "closed")
	want := []projectDoneEvent{{41, "The last open sub-issue of the Project #41 \"Stats display\" closed: #43 \"Show the chart\". Each sub-issue of the Project is closed. When the Project needs no more work, close it with close_project and its report."}}
	if got := waitForProjectDoneEvents(t, server, 1); !slices.Equal(got, want) {
		t.Fatalf("events after the second close = %+v, want %+v", got, want)
	}
	waitForPolls(t, fake)
	if got := projectDoneEvents(t, server); !slices.Equal(got, want) {
		t.Fatalf("events after more polls = %+v, want %+v", got, want)
	}

	fake.ReopenIssue(shop, 43)
	waitForIssueState(t, server, 43, "open")
	fake.CloseIssue(shop, 43)
	waitForIssueState(t, server, 43, "closed")
	if got := waitForProjectDoneEvents(t, server, 2); got[1] != want[0] {
		t.Errorf("second event = %+v, want %+v", got[1], want[0])
	}
}

func TestAnEvergreenProjectAndAProjectWithARecurringTaskGetNoProjectDoneEvent(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, "")
	setNow(server, friday)
	addProjectWithSubIssues(t, server, fake, 41, "Maintenance", map[int64]string{42: "Update the packages"})
	fake.AddLabel(shop, 41, "mobius:evergreen", "owner")
	addProjectWithSubIssues(t, server, fake, 51, "Stats display", map[int64]string{52: "Show the counters"})
	addRecurringTaskIn(t, server, hourly, planCheck, 51)
	addProjectWithSubIssues(t, server, fake, 61, "Search page", map[int64]string{62: "Add the search box"})
	testkit.WaitFor(t, func() bool {
		return countRows(t, server, "SELECT count(*) FROM issues WHERE repository = ? AND number = 41 AND evergreen = 1", shop) == 1
	})

	for _, number := range []int64{42, 52, 62} {
		fake.CloseIssue(shop, number)
		waitForIssueState(t, server, number, "closed")
	}

	events := waitForProjectDoneEvents(t, server, 1)
	waitForPolls(t, fake)
	if got := projectDoneEvents(t, server); !slices.Equal(got, events) || events[0].Issue != 61 {
		t.Errorf("events = %+v, want only the event of #61", got)
	}
}

func TestAProjectWithNoSubIssueAndAClosedProjectGetNoProjectDoneEvent(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, "")
	addProjectWithSubIssues(t, server, fake, 41, "Stats display", map[int64]string{42: "Show the counters"})
	addProjectWithSubIssues(t, server, fake, 51, "Search page", map[int64]string{52: "Add the search box"})
	addCopiedProject(t, server, fake, 61, "Empty")
	fake.CloseIssue(shop, 41)
	waitForIssueState(t, server, 41, "closed")

	fake.CloseIssue(shop, 42)
	waitForIssueState(t, server, 42, "closed")
	fake.CloseIssue(shop, 52)
	waitForIssueState(t, server, 52, "closed")

	events := waitForProjectDoneEvents(t, server, 1)
	waitForPolls(t, fake)
	if got := projectDoneEvents(t, server); !slices.Equal(got, events) || events[0].Issue != 51 {
		t.Errorf("events = %+v, want only the event of #51", got)
	}
}

func TestClosingTheLastOpenTaskIssueOfAProjectWithCloseTaskAddsTheProjectDoneEvent(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, "[[prompts]]\nwhen = \"Close it\"\ncall = { tool = \"close_task\", arguments = { repository = \"owner/shop\", n = 43, reason = \"Main has this work.\" } }\n")
	addProjectWithSubIssues(t, server, fake, 41, "Stats display", map[int64]string{42: "Show the counters", 43: "Show the chart"})
	fake.CloseIssue(shop, 42)
	waitForIssueState(t, server, 42, "closed")
	waitForPolls(t, fake)
	if events := projectDoneEvents(t, server); len(events) != 0 {
		t.Fatalf("events before the close = %+v", events)
	}

	session := run(t, server, leadSpec(t), "Close it")

	if calls := mcpCalls(t, server, session); len(calls) != 1 || calls[0]["result"] != "Closed #43." {
		t.Fatalf("calls = %+v", calls)
	}
	want := []projectDoneEvent{{41, "The last open sub-issue of the Project #41 \"Stats display\" closed: #43 \"Show the chart\". Each sub-issue of the Project is closed. When the Project needs no more work, close it with close_project and its report."}}
	if got := waitForProjectDoneEvents(t, server, 1); !slices.Equal(got, want) {
		t.Errorf("events = %+v, want %+v", got, want)
	}
	waitForPolls(t, fake)
	if got := projectDoneEvents(t, server); !slices.Equal(got, want) {
		t.Errorf("events after more polls = %+v, want %+v", got, want)
	}
}

func TestTheMergeOfTheLastTaskOfAProjectGivesTheEndEventBeforeTheProjectDoneEvent(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := approvable(t, fake, "merge", true)
	addCopiedProject(t, server, fake, 40, "Stats display")
	fake.AddSubIssue(shop, 40, 41)
	testkit.WaitFor(t, func() bool {
		return countRows(t, server, "SELECT count(*) FROM issues WHERE repository = ? AND number = 41 AND parent IS NOT NULL", shop) == 1
	})

	sendChat(t, server, leadChat, "Approve #41")

	waitForProjectDoneEvents(t, server, 1)
	rows, err := server.DB.Query("SELECT kind FROM lead_events WHERE repository = ? AND workstream = 12 AND kind IN ('end', 'project_done') ORDER BY id", shop)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var kinds []string
	for rows.Next() {
		var kind string
		if err := rows.Scan(&kind); err != nil {
			t.Fatal(err)
		}
		kinds = append(kinds, kind)
	}
	if want := []string{"end", "project_done"}; !slices.Equal(kinds, want) {
		t.Errorf("kinds = %v, want %v", kinds, want)
	}
}

func TestTheCloseOfTheIssueOfALiveTaskByAPersonGivesOneProjectDoneEventAtTheEndOfTheTask(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := approvable(t, fake, "merge", true)
	addCopiedProject(t, server, fake, 40, "Stats display")
	fake.AddSubIssue(shop, 40, 41)
	testkit.WaitFor(t, func() bool {
		return countRows(t, server, "SELECT count(*) FROM issues WHERE repository = ? AND number = 41 AND parent IS NOT NULL", shop) == 1
	})

	fake.CloseIssue(shop, 41)
	waitForIssueState(t, server, 41, "closed")
	waitForPolls(t, fake)
	if events := projectDoneEvents(t, server); len(events) != 0 {
		t.Fatalf("events before the end of the task = %+v", events)
	}

	sendChat(t, server, leadChat, "Approve #41")

	waitForProjectDoneEvents(t, server, 1)
	testkit.WaitFor(t, func() bool { return taskState(t, server) == "" })
	waitForPolls(t, fake)
	if events := projectDoneEvents(t, server); len(events) != 1 {
		t.Errorf("events = %+v", events)
	}
}
