package engine_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

// mergeWhenBlocked starts #41 until it waits for the merge button, adds #39 and #43 as blocked by #41 (#39 also by the
// open issue #88), and restarts the server with a poll interval of one hour.
func mergeWhenBlocked(t *testing.T, fake *testkit.FakeGitHub) *testserver.Server {
	t.Helper()
	fake.AddUserCode(testkit.AppID, "user-code", "owner")
	fake.AddIssue(shop, 88, "Invoice totals")
	dataDir := t.TempDir()
	first, _ := connectTaskIn(t, fake, dataDir, leadApproves+leadStarts, commits, keepSessionOpen)
	authorize(t, first)
	for _, number := range []int64{39, 43} {
		fake.AddIssue(shop, number, "Blocked issue")
		fake.AddSubIssue(shop, 12, number)
		fake.AddBlockedBy(shop, number, 41)
	}
	fake.AddBlockedBy(shop, 39, 88)
	fake.AddLabel(shop, 41, "mobius:ready", "owner")
	waitForReadyEvents(t, fake, first, 1)
	sendChat(t, first, leadChat, "Approve #41")
	waitForItem(t, first, "ready for review")
	testkit.WaitFor(t, func() bool { return taskState(t, first) == "ready_for_review" })
	waitForPolls(t, fake)
	first.Stop()
	cfg := testserver.Config(t, dataDir)
	cfg.PollInterval = time.Hour
	server := testserver.StartWith(t, cfg, fake.URL)
	testkit.WaitFor(t, server.Engine.PollEnded)
	testkit.WaitFor(t, server.Engine.AccessChecked)
	return server
}

func TestTheMergeOfTheLastBlockerStartsTheBlockedIssueWithARequestedStartBeforeTheNextPoll(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := mergeWhenBlocked(t, fake)
	for _, number := range []int64{39, 43} {
		if _, err := server.Engine.StartIssue(t.Context(), shop, number); err != nil {
			t.Fatal(err)
		}
	}

	setWorkstreamAutopilot(t, server, "merge")

	testkit.WaitFor(t, func() bool { return hasLiveTask(t, server, 43) })
	if hasLiveTask(t, server, 39) {
		t.Error("#39 started with an open blocker")
	}
}

func TestTheMergeOfTheLastBlockerStartsTheBlockedIssueOfAWorkstreamWithAutopilotBeforeTheNextPoll(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := mergeWhenBlocked(t, fake)

	setWorkstreamAutopilot(t, server, "start")
	if status, body := merge(t, server, waitForItem(t, server, "ready for review").ID); status != http.StatusOK {
		t.Fatalf("status = %d: %s", status, body)
	}

	testkit.WaitFor(t, func() bool { return hasLiveTask(t, server, 43) })
	if hasLiveTask(t, server, 39) {
		t.Error("#39 started with an open blocker")
	}
}

func TestTheCloseOfABlockerInALaterRepositoryStartsTheBlockedIssueInTheSamePoll(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	const zoo = "owner/zoo"
	fake.AddRepository(zoo)
	fake.AddIssue(zoo, 5, "Feed the lions")
	server := connectSeen(t, fake)
	fake.AddIssue(shop, 43, "Blocked issue")
	fake.AddSubIssue(shop, 12, 43)
	fake.AddForeignBlockedBy(shop, 43, zoo, 5)
	server.WaitForFirstPoll(t, zoo)
	waitForPolls(t, fake)
	if _, err := server.Engine.StartIssue(t.Context(), shop, 43); err != nil {
		t.Fatal(err)
	}
	waitForPolls(t, fake)
	if hasLiveTask(t, server, 43) {
		t.Fatal("#43 started with an open blocker")
	}

	fake.CloseIssue(zoo, 5)
	server.Engine.Poll(t.Context())

	if !hasLiveTask(t, server, 43) {
		t.Error("#43 did not start in the poll that read the close")
	}
}
