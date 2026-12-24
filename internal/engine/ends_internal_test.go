package engine

import (
	"testing"

	gh "github.com/google/go-github/v93/github"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
)

func TestAnIssueOfTheSameRepositoryInEachLetterCaseIsNotInAnotherRepository(t *testing.T) {
	t.Parallel()
	if inOtherRepository(&gh.Issue{RepositoryURL: new("https://api.github.com/repos/Owner/Shop")}, "owner/shop") {
		t.Error("the issue is in another repository")
	}
}

func TestAnIssueOfAnotherRepositoryIsInAnotherRepository(t *testing.T) {
	t.Parallel()
	for _, url := range []string{"https://api.github.com/repos/owner/billing", "https://api.github.com/repos/owner/workshop"} {
		if !inOtherRepository(&gh.Issue{RepositoryURL: &url}, "owner/shop") {
			t.Errorf("%s is the same repository", url)
		}
	}
}

func threadOf(resolved bool, body string, authors ...string) github.ReviewThread {
	comments := make([]github.ThreadComment, len(authors))
	for i, author := range authors {
		comments[i] = github.ThreadComment{Author: author}
	}
	comments[0].Body = body
	return github.ReviewThread{ID: "RT_1", Comment: 1, Resolved: resolved, Authors: authors, Comments: comments}
}

func openOf(resolved bool, authors ...string) bool {
	trusted := func(login string) bool { return login != "mallory" }
	return openThread(threadOf(resolved, "", authors...), trusted, "mobius-app[bot]")
}

func openFollowUpOf(resolved bool, authors ...string) bool {
	trusted := func(login string) bool { return login != "mallory" }
	return openThread(threadOf(resolved, "Later."+followUpMarker, authors...), trusted, "mobius-app[bot]")
}

func TestAFollowUpThreadWithNoReplyIsNotOpen(t *testing.T) {
	t.Parallel()
	if openFollowUpOf(false, "mobius-app[bot]") || openFollowUpOf(false, "mobius-app[bot]", "mobius-app[bot]", "mallory") {
		t.Error("the thread is open")
	}
}

func TestAFollowUpThreadWithAReplyOfATrustedUserIsOpen(t *testing.T) {
	t.Parallel()
	if !openFollowUpOf(false, "mobius-app[bot]", "mobius-app[bot]", "owner") {
		t.Error("the thread is not open")
	}
}

func TestAFindingOfTheReviewerWithNoReplyIsOpen(t *testing.T) {
	t.Parallel()
	if !openOf(false, "mobius-app[bot]") {
		t.Error("the finding is not open")
	}
}

func TestAThreadWithALastReplyOfTheMobiusAppIsNotOpen(t *testing.T) {
	t.Parallel()
	if openOf(false, "mobius-app[bot]", "mobius-app[bot]") || openOf(false, "owner", "Mobius-App[bot]") {
		t.Error("the thread is open")
	}
}

func TestACommentOfATrustedUserAfterAReplyOfTheMobiusAppIsOpen(t *testing.T) {
	t.Parallel()
	if !openOf(false, "owner", "mobius-app[bot]", "owner") {
		t.Error("the thread is not open")
	}
}

func TestAResolvedThreadIsNotOpen(t *testing.T) {
	t.Parallel()
	if openOf(true, "owner") {
		t.Error("the thread is open")
	}
}

func TestAThreadThatAnUntrustedAuthorStartedIsNotOpen(t *testing.T) {
	t.Parallel()
	if openOf(false, "mallory", "owner") {
		t.Error("the thread is open")
	}
}

func TestAReplyOfAnUntrustedAuthorDoesNotCount(t *testing.T) {
	t.Parallel()
	if openOf(false, "owner", "mobius-app[bot]", "mallory") {
		t.Error("the thread is open")
	}
}

func TestTheReportIsTheTextAfterTheLastToolCall(t *testing.T) {
	t.Parallel()
	a := &Agent{acpPrompted: true}
	for _, update := range [][2]string{
		{"agent_message_chunk", "I read the code."},
		{"tool_call", ""},
		{"tool_call_update", ""},
		{"agent_message_chunk", "Plans store "},
		{"agent_message_chunk", "cents."},
		{"agent_thought_chunk", "Done."},
	} {
		if err := a.addReply(t.Context(), update[0], "", update[1], false); err != nil {
			t.Fatal(err)
		}
	}
	if report := a.replyText(); report != "Plans store cents." {
		t.Errorf("report = %q", report)
	}
}

func TestAToolCallAfterTheFinalTextStartsANewReplyAndAFailedOrCancelledUpdateKeepsTheReply(t *testing.T) {
	t.Parallel()
	for _, c := range []struct{ name, status, want string }{
		{"failed", "failed", "The final text."},
		{"cancelled", "cancelled", "The final text."},
		{"completed", "completed", ""},
		{"no status", "", ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			a := &Agent{acpPrompted: true}
			for _, update := range [][3]string{
				{"agent_message_chunk", "", "The first text."},
				{"tool_call", "", ""},
				{"agent_message_chunk", "", "The final text."},
				{"tool_call_update", c.status, ""},
			} {
				if err := a.addReply(t.Context(), update[0], update[1], update[2], false); err != nil {
					t.Fatal(err)
				}
			}
			if report := a.replyText(); report != c.want {
				t.Errorf("report = %q, want %q", report, c.want)
			}
		})
	}
}

func TestAFollowUpCommentWithAMarkBeforeTheMarkerIsAFollowUpWithTheBodyOfTheFinding(t *testing.T) {
	t.Parallel()
	trusted := func(login string) bool { return login != "mallory" }
	thread := threadOf(false, "Name the unit.\n\n— Reviewer of #41"+followUpMarker, "mobius-app[bot]")

	body, isFollowUp := followUpBody(thread, "mobius-app[bot]", trusted)

	if !isFollowUp || body != "Name the unit." {
		t.Errorf("followUpBody = %q, %t", body, isFollowUp)
	}
}
