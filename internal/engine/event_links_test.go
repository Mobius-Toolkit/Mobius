package engine_test

import (
	"net/http"
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
)

// firstLines gives the first line of the text of each message.
func firstLines(messages []linkedRecord) []string {
	var lines []string
	for _, message := range messages {
		line, _, _ := strings.Cut(message.Text, "\n")
		lines = append(lines, line)
	}
	return lines
}

func TestTheEventOfTheEndOfATaskLinksTheTaskAndThePullRequest(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, sha := seedWaiting(t, fake, "ready_for_review")
	passMobius(fake, sha)

	fake.AddReview(shop, 42, "owner", "APPROVED", "")

	waitForLeadEvent(t, server, "end", " end of ")
	var got []linkedRecord
	testkit.WaitFor(t, func() bool {
		got = linkedMessages(t, server, leadChat, "Event")
		return len(got) > 0
	})
	want := []apiLink{
		{Text: `#41 "Add plan model"`, Kind: "task", Repository: shop, Number: 41},
		{Text: "PR #42 Add plan model", Kind: "pull_request", Repository: shop, Number: 42},
	}
	for _, message := range got {
		if !strings.Contains(message.Text, ` end of #41 "Add plan model": PR #42 Add plan model merged.`) {
			continue
		}
		if len(message.Links) != len(want) || message.Links[0] != want[0] || message.Links[1] != want[1] {
			t.Errorf("links = %+v, want %+v", message.Links, want)
		}
		return
	}
	t.Errorf("no event of the end of the task in %q", firstLines(got))
}

func TestTheEventOfARunByHandOfARecurringTaskNamesItAndKeepsItsId(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, "[[prompts]]\nreply = [\"Noted.\"]\n")
	setNow(server, friday)
	task := addRecurringTask(t, server, weekdays, weekdaysText)

	if status, text := postRun(t, server, task.ID); status != http.StatusOK {
		t.Fatalf("status = %d: %s", status, text)
	}

	var got []linkedRecord
	testkit.WaitFor(t, func() bool {
		got = linkedMessages(t, server, leadChat, "Event")
		return len(got) == 1
	})
	wantLine := friday.UTC().Format("2006-01-02 15:04 UTC") + " the Owner started the recurring task Check the plans. `0 8 * * 1-5` by hand:"
	if lines := firstLines(got); lines[0] != wantLine {
		t.Errorf("first line = %q, want %q", lines[0], wantLine)
	}
	if !strings.Contains(got[0].Text, "\n\nId of the recurring task: 1\n\n") {
		t.Errorf("the event has no id: %q", got[0].Text)
	}
	want := apiLink{Text: "Check the plans.", Kind: "recurring", Number: task.ID}
	if len(got[0].Links) != 1 || got[0].Links[0] != want {
		t.Errorf("links = %+v, want %+v", got[0].Links, want)
	}
}
