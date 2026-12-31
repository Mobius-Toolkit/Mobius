package engine_test

import (
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

// staleConflictInNeedsHuman starts a task whose stale pull request with a merge conflict goes to a human, and waits
// for it. The caller makes the pull request fresh to let Mobius continue the task.
func staleConflictInNeedsHuman(t *testing.T, fake *testkit.FakeGitHub, implementer string) *testserver.Server {
	t.Helper()
	server, _ := startReady(t, fake, "", implementer)
	fake.SetCreatedAt(shop, pullRequestNumber, 0)
	fake.CommitFile(shop, "plan.txt", "dollars\n", "Use dollars")
	testkit.WaitFor(t, func() bool { return taskState(t, server) == "needs_human" && pullRequestHasNeedsHuman(fake) })
	return server
}

// stoppedOnFailedCI starts a task whose only fix round made no commit, so the failed check run of its head hands it to
// a human. It gives the id of the check run.
func stoppedOnFailedCI(t *testing.T, fake *testkit.FakeGitHub, adjust func(*config.Config)) (*testserver.Server, int64) {
	t.Helper()
	server, _ := connectTask(t, fake, leadStarts, fixesNothing, adjust)
	sha := approvalHead(t, server, fake)
	id := fake.AddCheckRun(shop, checkRun("build", sha, "completed", "failure"))
	testkit.WaitFor(t, func() bool { return taskState(t, server) == "needs_human" && hasLabel(fake, "mobius:needs-human") })
	return server, id
}

func staleItems(t *testing.T, server *testserver.Server) int {
	t.Helper()
	count := 0
	for _, item := range inbox(t, server) {
		if item.Kind == "stopped" {
			count++
		}
	}
	return count
}

func TestATaskInNeedsHumanWithAMergeConflictGetsAConflictRoundAndGoesToApprovalWithNoNeedsHumanLabel(t *testing.T) {
	fake := testkit.NewFakeGitHub(t)
	server := staleConflictInNeedsHuman(t, fake, mergesCents)
	first := head(t, fake, "mobius/41")
	stopped := liveTask(t, server, 41)

	fake.SetCreatedAt(shop, pullRequestNumber, time.Now().Unix())

	waitForReadyEvents(t, fake, server, 2)
	merged := head(t, fake, "mobius/41")
	isAncestor(t, fake, first, merged)
	isAncestor(t, fake, "main", merged)
	testkit.WaitFor(t, func() bool {
		return taskState(t, server) == "approval" && !hasLabel(fake, "mobius:needs-human") && !pullRequestHasNeedsHuman(fake)
	})
	task := liveTask(t, server, 41)
	if task.FixRounds != stopped.FixRounds || task.ReviewRounds != stopped.ReviewRounds || task.WorkerRestarts != stopped.WorkerRestarts {
		t.Errorf("task = %+v, stopped = %+v", task, stopped)
	}
	if count := implementers(t, server); count != 2 {
		t.Errorf("Implementers = %d", count)
	}
	testkit.WaitFor(t, func() bool { return staleItems(t, server) == 0 })
}

func TestAStalePullRequestInNeedsHumanGetsNoConflictRoundAndNoNewStaleItem(t *testing.T) {
	fake := testkit.NewFakeGitHub(t)
	server := staleConflictInNeedsHuman(t, fake, mergesCents)

	waitForPolls(t, fake)

	if count := implementers(t, server); count != 1 {
		t.Errorf("Implementers = %d", count)
	}
	if count := staleItems(t, server); count != 1 {
		t.Errorf("stale items = %d", count)
	}
}

func TestAFailedAutomaticConflictRoundStartsNoSecondRoundOnTheSameHead(t *testing.T) {
	fake := testkit.NewFakeGitHub(t)
	server := staleConflictInNeedsHuman(t, fake, commits+"\n"+conflictWhen+"shell = \"true\"\n")
	first := head(t, fake, "mobius/41")

	fake.SetCreatedAt(shop, pullRequestNumber, time.Now().Unix())

	waitForLeadPrompt(t, server, " stop of #41 \"Add plan model\": the conflict round did not merge the base branch.")
	testkit.WaitFor(t, func() bool { return taskState(t, server) == "needs_human" && hasLabel(fake, "mobius:needs-human") })
	waitForPolls(t, fake)

	if got := head(t, fake, "mobius/41"); got != first {
		t.Errorf("head = %s", got)
	}
	if count := implementers(t, server); count != 2 {
		t.Errorf("Implementers = %d", count)
	}
	if state := taskState(t, server); state != "needs_human" {
		t.Errorf("state = %s", state)
	}
}

func TestAFailedAutomaticConflictRoundThatPushedACommitStartsNoSecondRound(t *testing.T) {
	fake := testkit.NewFakeGitHub(t)
	server := staleConflictInNeedsHuman(t, fake, commits+"\n"+conflictWhen+"shell = \"echo extra > extra.txt && git add extra.txt && git commit -q -m Extra\"\n")
	first := head(t, fake, "mobius/41")

	fake.SetCreatedAt(shop, pullRequestNumber, time.Now().Unix())

	waitForLeadPrompt(t, server, " stop of #41 \"Add plan model\": the conflict round did not merge the base branch.")
	testkit.WaitFor(t, func() bool { return taskState(t, server) == "needs_human" && hasLabel(fake, "mobius:needs-human") })
	pushed := head(t, fake, "mobius/41")
	waitForPolls(t, fake)

	if pushed == first {
		t.Errorf("head = %s", pushed)
	}
	if got := head(t, fake, "mobius/41"); got != pushed {
		t.Errorf("head = %s", got)
	}
	if count := implementers(t, server); count != 2 {
		t.Errorf("Implementers = %d", count)
	}
	if state := taskState(t, server); state != "needs_human" {
		t.Errorf("state = %s", state)
	}
}

func TestAPassedCIOnTheHeadOfAStopOnFailedCIMovesTheTaskToApprovalWithNoNeedsHumanLabel(t *testing.T) {
	fake := testkit.NewFakeGitHub(t)
	server, id := stoppedOnFailedCI(t, fake, noChange)
	sha := head(t, fake, "mobius/41")
	stopped := liveTask(t, server, 41)

	fake.SetCheckRunStatus(id, "completed", "success")

	waitForReadyEvents(t, fake, server, 2)
	testkit.WaitFor(t, func() bool {
		return taskState(t, server) == "approval" && !hasLabel(fake, "mobius:needs-human") && !pullRequestHasNeedsHuman(fake)
	})
	task := liveTask(t, server, 41)
	if task.FixRounds != stopped.FixRounds || task.ReviewRounds != stopped.ReviewRounds || task.WorkerRestarts != stopped.WorkerRestarts {
		t.Errorf("task = %+v, stopped = %+v", task, stopped)
	}
	if got := head(t, fake, "mobius/41"); got != sha {
		t.Errorf("head = %s", got)
	}
	if count := implementers(t, server); count != 2 {
		t.Errorf("Implementers = %d", count)
	}
}

func TestAPassedCIOnTheHeadOfAStopOnFailedCIDismissesTheStoppedItemBeforeTheNextPoll(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, id := stoppedOnFailedCI(t, fake, noChange)
	testkit.WaitFor(t, func() bool { return staleItems(t, server) == 1 })
	before := len(fake.Requests())

	fake.SetCheckRunStatus(id, "completed", "success")

	var dismissedAt string
	testkit.WaitFor(t, func() bool {
		err := server.DB.QueryRow("SELECT coalesce(max(dismissed_at), '') FROM inbox_items WHERE kind = 'stopped' AND issue = 41").Scan(&dismissedAt)
		if err != nil {
			t.Fatal(err)
		}
		return dismissedAt != ""
	})
	dismissed, err := time.Parse(time.RFC3339Nano, dismissedAt)
	if err != nil {
		t.Fatal(err)
	}
	removed := false
	for _, request := range fake.Requests()[before:] {
		if request.Method == "DELETE" && request.Path == "/repos/owner/shop/issues/41/labels/mobius:needs-human" {
			removed = true
		}
		if removed && request.Method == "GET" && request.Path == "/installation/repositories" && strings.HasPrefix(request.UserAgent, "go-github/") {
			if request.Time.Before(dismissed) {
				t.Errorf("the next poll started at %s, the item was dismissed at %s", request.Time.UTC().Format(time.RFC3339Nano), dismissedAt)
			}
			break
		}
	}
	if !removed {
		t.Errorf("mobius:needs-human was not removed after request %d", before)
	}
}

func TestAPassedCIOnANewHeadOfAStopOnFailedCIMovesTheTaskToApprovalWithNoResume(t *testing.T) {
	fake := testkit.NewFakeGitHub(t)
	server, _ := stoppedOnFailedCI(t, fake, noChange)
	stopped := head(t, fake, "mobius/41")
	work := t.TempDir()
	testkit.Git(t, work, "clone", "--branch=mobius/41", fake.Remote(shop), ".")
	testkit.Git(t, work, "commit", "--allow-empty", "-m", "Fix by a human")
	testkit.Git(t, work, "push", "origin", "HEAD:refs/heads/mobius/41")
	fixed := head(t, fake, "mobius/41")

	fake.AddCheckRun(shop, checkRun("build", fixed, "completed", "success"))

	testkit.WaitFor(t, func() bool {
		return taskState(t, server) == "approval" && !hasLabel(fake, "mobius:needs-human") && !pullRequestHasNeedsHuman(fake)
	})
	if fixed == stopped {
		t.Errorf("head = %s", fixed)
	}
	if count := implementers(t, server); count != 2 {
		t.Errorf("Implementers = %d", count)
	}
}

func TestAStopOnTheRoundLimitStaysInNeedsHumanWhenTheCIPasses(t *testing.T) {
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectTask(t, fake, leadStarts, fixes, func(cfg *config.Config) { cfg.MaxFixRounds = 1 })
	sha := approvalHead(t, server, fake)
	if _, err := server.DB.Exec("UPDATE tasks SET fix_rounds = 1 WHERE issue = 41"); err != nil {
		t.Fatal(err)
	}
	id := fake.AddCheckRun(shop, checkRun("build", sha, "completed", "failure"))
	testkit.WaitFor(t, func() bool { return taskState(t, server) == "needs_human" && hasLabel(fake, "mobius:needs-human") })

	fake.SetCheckRunStatus(id, "completed", "success")
	waitForPolls(t, fake)

	if state := taskState(t, server); state != "needs_human" {
		t.Errorf("state = %s", state)
	}
	if !hasLabel(fake, "mobius:needs-human") {
		t.Errorf("labels = %v", fake.Labels(shop, 41))
	}
	if events := readyEvents(t, server); events != 1 {
		t.Errorf("events = %d", events)
	}
}

func TestACommentOfATrustedUserOnTheIssueOfATaskInNeedsHumanContinuesTheTaskAndResetsItsCounters(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := stoppedOnFailedCI(t, fake, noChange)
	if stopped := liveTask(t, server, 41); stopped.FixRounds != 1 {
		t.Fatalf("fix rounds = %d", stopped.FixRounds)
	}
	before := implementers(t, server)

	fake.AddComment(shop, 41, "owner", "Continue now.")

	testkit.WaitFor(t, func() bool { return implementers(t, server) == before+1 })
	testkit.WaitFor(t, func() bool { return taskState(t, server) == "needs_human" && hasLabel(fake, "mobius:needs-human") })
	if task := liveTask(t, server, 41); task.FixRounds != 1 {
		t.Errorf("fix rounds = %d", task.FixRounds)
	}
	testkit.WaitFor(t, func() bool {
		return slices.ContainsFunc(leadPrompts(t, server), func(prompt string) bool { return strings.Contains(prompt, "> Continue now.") })
	})
}

func TestACommentOfTheLeadWithGhOnTheIssueOfATaskInNeedsHumanDoesNotContinueTheTask(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := stoppedOnFailedCI(t, fake, noChange)
	stopped := liveTask(t, server, 41)
	before := implementers(t, server)

	fake.AddAppComment(shop, 41, "owner", "The fix is in the Done list.")
	waitForPolls(t, fake)
	waitForPolls(t, fake)

	task := liveTask(t, server, 41)
	if task.State != "needs_human" || task.FixRounds != stopped.FixRounds || task.ReviewRounds != stopped.ReviewRounds || task.WorkerRestarts != stopped.WorkerRestarts {
		t.Errorf("task = %+v, stopped = %+v", task, stopped)
	}
	if count := implementers(t, server); count != before {
		t.Errorf("Implementers = %d", count)
	}
}

func TestACommentThatIsOlderThanTheStopOfATaskInNeedsHumanDoesNotContinueTheTask(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := stoppedOnFailedCI(t, fake, noChange)
	before := implementers(t, server)

	fake.AddCommentCreatedAt(shop, 41, "owner", "Use cents.", time.Now().Add(-time.Hour))
	testkit.WaitFor(t, func() bool {
		return slices.ContainsFunc(leadPrompts(t, server), func(prompt string) bool { return strings.Contains(prompt, "> Use cents.") })
	})
	waitForPolls(t, fake)

	if state := taskState(t, server); state != "needs_human" {
		t.Errorf("state = %s", state)
	}
	if count := implementers(t, server); count != before {
		t.Errorf("Implementers = %d", count)
	}
}

func TestAnEditOfAnOldCommentDoesNotHideANewCommentThatContinuesATaskInNeedsHuman(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := stoppedOnFailedCI(t, fake, noChange)
	oldComment := fake.AddCommentCreatedAt(shop, 41, "owner", "Use cents.", time.Now().Add(-time.Hour))
	testkit.WaitFor(t, func() bool {
		return slices.ContainsFunc(leadPrompts(t, server), func(prompt string) bool { return strings.Contains(prompt, "> Use cents.") })
	})
	waitForPolls(t, fake)
	before := implementers(t, server)

	fake.AddComment(shop, 41, "owner", "Continue now.")
	fake.EditComment(shop, oldComment, "Use cents, please.")

	testkit.WaitFor(t, func() bool { return implementers(t, server) == before+1 })
}

func TestAResumeOfAStalePullRequestWithAConflictDoesNotStopAgainDuringPoll(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddUserCode(testkit.AppID, "user-code", "owner")
	server := staleConflictInNeedsHuman(t, fake, mergesCents)
	authorize(t, server)
	waitForItem(t, server, "stopped")

	actions := fake.HoldNextOf("GET /repos/{owner}/{repo}/actions/runs", "/repos/owner/shop/actions/runs")
	testkit.WaitFor(t, func() bool {
		return slices.ContainsFunc(fake.Requests(), func(r testkit.Request) bool {
			return r.Method == http.MethodGet && r.Path == "/repos/owner/shop/actions/runs" && r.Status == 0
		})
	})
	closePoll := fake.HoldNextOf("GET /repos/{owner}/{repo}/issues/{number}", "/repos/owner/shop/issues/41")
	actions()
	testkit.WaitFor(t, func() bool {
		return slices.ContainsFunc(fake.Requests(), func(r testkit.Request) bool {
			return r.Method == http.MethodGet && r.Path == "/repos/owner/shop/issues/41" && r.Status == 0
		})
	})

	release := fake.HoldNextOf("GET /repos/{owner}/{repo}/issues/{number}/comments", "/repos/owner/shop/issues/42/comments")
	type result struct {
		status int
		body   string
		err    error
	}
	resumed := make(chan result, 1)
	go func() {
		request, err := http.NewRequestWithContext(t.Context(), http.MethodPost, server.URL+"/api/repositories/owner/shop/issues/41/resume", nil)
		if err != nil {
			resumed <- result{err: err}
			return
		}
		response, err := server.Client.Do(request)
		if err != nil {
			resumed <- result{err: err}
			return
		}
		defer func() { _ = response.Body.Close() }()
		body, err := io.ReadAll(response.Body)
		resumed <- result{status: response.StatusCode, body: string(body), err: err}
	}()
	testkit.WaitFor(t, func() bool {
		return slices.ContainsFunc(fake.Requests(), func(r testkit.Request) bool {
			return r.Method == http.MethodGet && r.Path == "/repos/owner/shop/issues/42/comments" && r.Status == 0
		})
	})
	issuePolls := func() int {
		n := 0
		for _, r := range fake.Requests() {
			if r.Method == http.MethodGet && r.Path == "/repos/owner/shop/issues" {
				n++
			}
		}
		return n
	}
	before := issuePolls()
	closePoll()
	testkit.WaitFor(t, func() bool { return issuePolls() > before })
	release()
	got := <-resumed
	if got.err != nil {
		t.Fatal(got.err)
	}
	if got.status != http.StatusOK {
		t.Fatalf("status = %d: %s", got.status, got.body)
	}

	testkit.WaitFor(t, func() bool { return taskState(t, server) == "approval" && !hasLabel(fake, "mobius:needs-human") })
	var staleEvents int
	if err := server.DB.QueryRow("SELECT count(*) FROM lead_events WHERE kind = 'stale_pull_request' AND issue = 41").Scan(&staleEvents); err != nil {
		t.Fatal(err)
	}
	if staleEvents != 1 {
		t.Errorf("stale_pull_request events = %d, want 1", staleEvents)
	}
}
