package engine_test

import (
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
)

const maxCountedRequests = 10

func TestAPollWithNoChangeSendsAtMostTenRequestsThatCountAgainstTheLimit(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	const workstreams = 12
	for number := int64(1); number <= workstreams; number++ {
		fake.AddIssue(shop, number, fmt.Sprintf("Workstream %d", number))
		fake.AddLabel(shop, number, "mobius:workstream", "owner")
		fake.AddLabel(shop, number, "mobius:autopilot", "owner")
	}
	for i := int64(0); i < 100; i++ {
		number := 101 + i
		parent := 1 + i%workstreams
		if i%5 == 4 {
			parent = number - 1
		}
		fake.AddIssue(shop, number, fmt.Sprintf("Closed node %d", number))
		fake.AddSubIssue(shop, parent, number)
		fake.CloseIssue(shop, number)
	}
	server := startAutopilot(t, fake, func(*config.Config) {}, "")
	server.WaitForFirstPoll(t, shop)
	waitForPolls(t, fake)
	waitForPolls(t, fake)

	requests := fake.Requests()
	var starts []int
	for i, request := range requests {
		// The Bun access check also reads /installation/repositories, so only the issue list marks a poll of the engine.
		if request.Method == http.MethodGet && request.Path == "/repos/"+shop+"/issues" {
			starts = append(starts, i)
		}
	}
	last := len(starts) - 1
	poll := requests[starts[last-1]:starts[last]]
	subIssueReads := map[string]bool{}
	for _, request := range poll {
		if request.Method == http.MethodGet {
			subIssueReads[request.Path] = true
		}
	}
	for number := 1; number <= 200; number++ {
		if number > workstreams && number < 101 {
			continue
		}
		path := fmt.Sprintf("/repos/%s/issues/%d/sub_issues", shop, number)
		if open := number <= workstreams; subIssueReads[path] != open {
			t.Errorf("the measured poll reads %s = %t, want %t", path, subIssueReads[path], open)
		}
	}
	var counted []string
	for _, request := range poll {
		if request.Status == http.StatusNotModified || request.Path == "/app/installations" || strings.HasSuffix(request.Path, "/access_tokens") {
			continue
		}
		counted = append(counted, request.Method+" "+request.Path)
	}

	if len(counted) > maxCountedRequests {
		t.Errorf("%d requests count against the limit, want at most %d:\n%s", len(counted), maxCountedRequests, strings.Join(counted, "\n"))
	}
}
