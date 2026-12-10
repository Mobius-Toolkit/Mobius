package engine_test

import (
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
)

func TestAPollReadsNoSubIssuesOfATaskThatHasNoneAndStillFindsANewSubIssue(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := startWithTasks(t, fake)
	waitForPolls(t, fake)
	parentReads := fake.SubIssueReads(shop, 41)
	leafReads := fake.SubIssueReads(shop, 50)

	testkit.WaitFor(t, func() bool { return fake.SubIssueReads(shop, 41) >= parentReads+2 })
	if got := fake.SubIssueReads(shop, 50); got != leafReads {
		t.Errorf("reads of the sub-issues of #50 = %d, want %d", got, leafReads)
	}

	fake.CreateIssue(shop, 60, "Invoice model", "Store invoices.", "alice")
	fake.AddSubIssueBy(shop, 50, 60, "owner")

	testkit.WaitFor(t, func() bool {
		return slices.Contains(issueNumbers(t, server), 60)
	})
	want := []copiedIssue{
		{Workstream: 12, Number: 41, Parent: 12, State: "open", Author: "owner"},
		{Workstream: 12, Number: 50, Parent: 41, State: "open", Author: "owner"},
		{Workstream: 12, Number: 60, Parent: 50, State: "open", Author: "alice"},
	}
	if got := copiedIssues(t, server); !reflect.DeepEqual(got, want) {
		t.Errorf("issues = %+v, want %+v", got, want)
	}
	testkit.WaitFor(t, func() bool {
		return doneChangesOfPersons(t, server) == 1 && incomingChanges(t, server, "pending") == 0
	})
}

func TestAPollReadsTheBlockersOfSeveralTasksAtTheSameTime(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddIssue(shop, 12, "Integrate loyalty plans")
	fake.AddLabel(shop, 12, "mobius:workstream", "owner")
	fake.AddIssue(shop, 41, "Add plan model")
	fake.AddSubIssue(shop, 12, 41)
	fake.AddIssue(shop, 42, "Add plan prices")
	fake.AddSubIssue(shop, 12, 42)
	fake.AddIssue(shop, 50, "Store the price in cents")
	fake.AddBlockedBy(shop, 41, 50)
	fake.AddBlockedBy(shop, 42, 50)
	startCopied(t, fake)
	waitForPolls(t, fake)
	route := "GET /repos/{owner}/{repo}/issues/{number}/dependencies/blocked_by"
	path41 := "/repos/" + shop + "/issues/41/dependencies/blocked_by"
	path42 := "/repos/" + shop + "/issues/42/dependencies/blocked_by"

	release41 := fake.HoldNextOf(route, path41)
	release42 := fake.HoldNextOf(route, path42)

	testkit.WaitFor(t, func() bool {
		waiting := map[string]bool{}
		for _, request := range fake.Requests() {
			if request.Status == 0 && strings.HasSuffix(request.Path, "/dependencies/blocked_by") {
				waiting[request.Path] = true
			}
		}
		return waiting[path41] && waiting[path42]
	})
	release41()
	release42()
}
