package engine_test

import (
	"maps"
	"slices"
	"strings"
	"testing"

	sdk "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

func editBodyCall(when, arguments string) string {
	return "[[prompts]]\nwhen = \"" + when + "\"\ncall = { tool = \"edit_issue_body\", arguments = " + arguments + " }\n\n"
}

func TestEditIssueBodyChangesIssuesBodyAndWritesGitHubWithChatLink(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake,
		editBodyCall("Edit #41.", `{ repository = "owner/shop", n = 41, body = "Updated goal.\n\n- Check item" }`)+seen,
		withUIURL)
	fake.AddIssue(shop, 41, "Plan API")
	fake.SetBody(shop, 41, "Old body")
	fake.AddSubIssue(shop, 12, 41)
	waitForTasks(t, server, []taskLine{line(41, "Plan API", "open", 0)})

	session := run(t, server, leadSpec(t), "Edit #41.")

	if got := reply(t, server, session); got != "Changed the body of owner/shop#41." {
		t.Errorf("reply = %q", got)
	}
	var dbBody string
	if err := server.DB.QueryRow("SELECT body FROM issues WHERE repository = ? AND number = 41", shop).Scan(&dbBody); err != nil {
		t.Fatal(err)
	}
	if dbBody != "Updated goal.\n\n- Check item" {
		t.Errorf("issues.body = %q", dbBody)
	}
	var changes []string
	rows, err := server.DB.Query(`SELECT c.field || ':' || c.status FROM outgoing_changes c
		JOIN issues i ON i.id = c.issue
		WHERE i.repository = ? AND i.number = 41`, shop)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var entry string
		if err := rows.Scan(&entry); err != nil {
			t.Fatal(err)
		}
		changes = append(changes, entry)
	}
	if !slices.Equal(changes, []string{"body:sent"}) {
		t.Errorf("outgoing changes = %v", changes)
	}
	wantGH := "Updated goal.\n\n- Check item\n\n[Open the Lead chat in Mobius](https://mobius.example.com/workstreams/owner/shop/12)"
	if _, gotGH := fake.Issue(shop, 41); gotGH != wantGH {
		t.Errorf("github body = %q, want %q", gotGH, wantGH)
	}
}

func TestEditIssueBodyKeepsTheNewBodyAcrossAPollBeforeSend(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake,
		editBodyCall("Edit #41.", `{ repository = "owner/shop", n = 41, body = "New body before send" }`)+seen,
		withUIURL)
	fake.AddIssue(shop, 41, "Plan API")
	fake.SetBody(shop, 41, "Old body on GitHub")
	fake.AddSubIssue(shop, 12, 41)
	waitForTasks(t, server, []taskLine{line(41, "Plan API", "open", 0)})
	fake.FailBodyWrites(true)

	session := run(t, server, leadSpec(t), "Edit #41.")

	if got := reply(t, server, session); got != "Mobius sends the body of owner/shop#41 to GitHub later." {
		t.Errorf("reply = %q", got)
	}
	if _, gotGH := fake.Issue(shop, 41); gotGH != "Old body on GitHub" {
		t.Fatalf("github body while failing = %q", gotGH)
	}

	fake.SetTitle(shop, 41, "Plan API updated")
	testkit.WaitFor(t, func() bool {
		var title string
		_ = server.DB.QueryRow("SELECT title FROM issues WHERE repository = ? AND number = 41", shop).Scan(&title)
		return title == "Plan API updated"
	})
	var dbBody string
	if err := server.DB.QueryRow("SELECT body FROM issues WHERE repository = ? AND number = 41", shop).Scan(&dbBody); err != nil {
		t.Fatal(err)
	}
	if dbBody != "New body before send" {
		t.Errorf("issues.body after poll = %q, want %q", dbBody, "New body before send")
	}

	fake.FailBodyWrites(false)
	wantGH := "New body before send\n\n[Open the Lead chat in Mobius](https://mobius.example.com/workstreams/owner/shop/12)"
	testkit.WaitFor(t, func() bool {
		_, gotGH := fake.Issue(shop, 41)
		return gotGH == wantGH
	})
}

func TestEditIssueBodyRefusesAnIssueOfAnotherWorkstream(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake,
		editBodyCall("Edit #60.", `{ repository = "owner/shop", n = 60, body = "Other" }`)+
			editBodyCall("Edit #12.", `{ repository = "owner/shop", n = 12, body = "Workstream" }`)+
			editBodyCall("Edit #45.", `{ repository = "owner/shop", n = 45, body = "PR" }`)+
			seen,
		withUIURL)
	fake.AddIssue(shop, 13, "Billing")
	fake.AddLabel(shop, 13, "mobius:workstream", "owner")
	fake.AddIssue(shop, 60, "Invoice model")
	fake.SetBody(shop, 60, "Original 60")
	fake.AddSubIssue(shop, 13, 60)
	fake.AddPullRequest(shop, 45, "A pull request")
	testkit.WaitFor(t, func() bool {
		var count int
		_ = server.DB.QueryRow("SELECT count(*) FROM issues WHERE repository = ? AND number = 60", shop).Scan(&count)
		return count == 1
	})

	session := run(t, server, leadSpec(t), "Edit #60.", "Edit #12.", "Edit #45.")

	want := "error: owner/shop#60 is not in this Workstream." +
		"error: owner/shop#12 is a Workstream issue." +
		"error: owner/shop#45 is not an issue."
	if got := reply(t, server, session); got != want {
		t.Errorf("reply = %q", got)
	}
	var dbBody string
	if err := server.DB.QueryRow("SELECT body FROM issues WHERE repository = ? AND number = 60", shop).Scan(&dbBody); err != nil {
		t.Fatal(err)
	}
	if dbBody != "Original 60" {
		t.Errorf("issues.body of 60 = %q", dbBody)
	}
	if _, gotGH := fake.Issue(shop, 60); gotGH != "Original 60" {
		t.Errorf("github body of 60 = %q", gotGH)
	}
	var changes int
	if err := server.DB.QueryRow("SELECT count(*) FROM outgoing_changes WHERE issue IS NOT NULL").Scan(&changes); err != nil || changes != 0 {
		t.Errorf("outgoing changes = %d, %v", changes, err)
	}
}

func TestEditIssueBodyRemovesTheFooterOfACreatedIssueFromItsInput(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := connectWith(t, fake, "[[prompts]]\nreply = [\"Seen\"]\n", withUIURL)
	fake.AddIssue(shop, 41, "Plan table")
	fake.AddSubIssue(shop, 12, 41)
	start(t, server, leadSpec(t))
	callTool := mcpCaller(t, dataDir)
	created := callTool("create_issue", map[string]any{"repository": "owner/shop", "title": "Add plan model", "body": "Plans have a price.", "parent": "owner/shop#12", "blocked_by": []string{}})
	if created != "Created owner/shop#42." {
		t.Fatalf("create_issue = %q", created)
	}
	_, createdBody := fake.Issue(shop, 42)
	footer := strings.TrimPrefix(createdBody, "Plans have a price.\n\n")
	if !strings.HasPrefix(footer, chatLink+"\n\n"+leadLinkMark+"\n\n<!-- mobius:write ") {
		t.Fatalf("created body = %q", createdBody)
	}

	edited := callTool("edit_issue_body", map[string]any{"repository": "owner/shop", "n": 42, "body": "Plans have a name.\n\n" + footer})

	if edited != "Changed the body of owner/shop#42." {
		t.Errorf("edit_issue_body = %q", edited)
	}
	if _, gotGH := fake.Issue(shop, 42); gotGH != "Plans have a name.\n\n"+chatLink {
		t.Errorf("github body = %q", gotGH)
	}
	var dbBody string
	if err := server.DB.QueryRow("SELECT body FROM issues WHERE repository = ? AND number = 42", shop).Scan(&dbBody); err != nil {
		t.Fatal(err)
	}
	if dbBody != "Plans have a name." {
		t.Errorf("issues.body = %q", dbBody)
	}
}

func mcpCaller(t *testing.T, dataDir string) func(name string, arguments map[string]any) string {
	t.Helper()
	client := sdk.NewClient(&sdk.Implementation{Name: "test", Version: "0.1.0"}, nil)
	connection, err := client.Connect(t.Context(), &sdk.StreamableClientTransport{Endpoint: mcpURL(t, dataDir)}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = connection.Close() })
	return func(name string, arguments map[string]any) string {
		result, err := connection.CallTool(t.Context(), &sdk.CallToolParams{Name: name, Arguments: arguments})
		if err != nil {
			t.Fatal(err)
		}
		return result.Content[0].(*sdk.TextContent).Text
	}
}

// editBodyServer starts a Lead with issue 41 in the Workstream 12, whose body on GitHub is body, and waits until the
// database has that body.
func editBodyServer(t *testing.T, body string) (*testserver.Server, *testkit.FakeGitHub, func(name string, arguments map[string]any) string) {
	t.Helper()
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := connectWith(t, fake, "[[prompts]]\nreply = [\"Seen\"]\n", withUIURL)
	fake.AddIssue(shop, 41, "Plan table")
	fake.SetBody(shop, 41, body)
	fake.AddSubIssue(shop, 12, 41)
	start(t, server, leadSpec(t))
	testkit.WaitFor(t, func() bool { return storedBody(t, server, 41) == body })
	return server, fake, mcpCaller(t, dataDir)
}

func storedBody(t *testing.T, server *testserver.Server, number int) string {
	t.Helper()
	var body string
	_ = server.DB.QueryRow("SELECT body FROM issues WHERE repository = ? AND number = ?", shop, number).Scan(&body)
	return body
}

func bodyChanges(t *testing.T, server *testserver.Server) int {
	t.Helper()
	var count int
	if err := server.DB.QueryRow("SELECT count(*) FROM outgoing_changes WHERE field = 'body'").Scan(&count); err != nil {
		t.Fatal(err)
	}
	return count
}

func TestEditIssueBodyReplacementsChangeTwoPartsOfTheBody(t *testing.T) {
	t.Parallel()
	server, fake, callTool := editBodyServer(t, "Goal\nPrice: 5\nUnit: cents\nOwner: ops")

	got := callTool("edit_issue_body", map[string]any{"repository": "owner/shop", "n": 41, "body": "", "replacements": []map[string]string{
		{"old": "Price: 5", "new": "Price: 7 (see Unit)"},
		{"old": "(see Unit)", "new": "(in cents)"},
	}})

	if got != "Changed the body of owner/shop#41." {
		t.Errorf("edit_issue_body = %q", got)
	}
	want := "Goal\nPrice: 7 (in cents)\nUnit: cents\nOwner: ops"
	if body := storedBody(t, server, 41); body != want {
		t.Errorf("issues.body = %q, want %q", body, want)
	}
	if _, gotGH := fake.Issue(shop, 41); gotGH != want+"\n\n"+chatLink {
		t.Errorf("github body = %q", gotGH)
	}
}

func TestEditIssueBodyReplacementWithAnEmptyNewRemovesTheText(t *testing.T) {
	t.Parallel()
	server, fake, callTool := editBodyServer(t, "Keep this.\nRemove this line.\nKeep that.")

	got := callTool("edit_issue_body", map[string]any{"repository": "owner/shop", "n": 41, "replacements": []map[string]string{
		{"old": "Remove this line.\n", "new": ""},
	}})

	if got != "Changed the body of owner/shop#41." {
		t.Errorf("edit_issue_body = %q", got)
	}
	if body := storedBody(t, server, 41); body != "Keep this.\nKeep that." {
		t.Errorf("issues.body = %q", body)
	}
	if _, gotGH := fake.Issue(shop, 41); gotGH != "Keep this.\nKeep that.\n\n"+chatLink {
		t.Errorf("github body = %q", gotGH)
	}
}

func TestEditIssueBodyReplacementsInACreatedIssueKeepOneFooter(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := connectWith(t, fake, "[[prompts]]\nreply = [\"Seen\"]\n", withUIURL)
	fake.AddIssue(shop, 41, "Plan table")
	fake.AddSubIssue(shop, 12, 41)
	start(t, server, leadSpec(t))
	callTool := mcpCaller(t, dataDir)
	created := callTool("create_issue", map[string]any{"repository": "owner/shop", "title": "Add plan model", "body": "Plans have a price.", "parent": "owner/shop#12", "blocked_by": []string{}})
	if created != "Created owner/shop#42." {
		t.Fatalf("create_issue = %q", created)
	}

	got := callTool("edit_issue_body", map[string]any{"repository": "owner/shop", "n": 42, "replacements": []map[string]string{
		{"old": "price", "new": "name"},
	}})

	if got != "Changed the body of owner/shop#42." {
		t.Errorf("edit_issue_body = %q", got)
	}
	if _, gotGH := fake.Issue(shop, 42); gotGH != "Plans have a name.\n\n"+chatLink {
		t.Errorf("github body = %q", gotGH)
	}
	if body := storedBody(t, server, 42); body != "Plans have a name." {
		t.Errorf("issues.body = %q", body)
	}
}

func TestEditIssueBodyRefusesABadCallAndChangesNothing(t *testing.T) {
	t.Parallel()
	const original = "alpha beta\nbeta gamma"
	server, fake, callTool := editBodyServer(t, original)
	changes := bodyChanges(t, server)

	for _, c := range []struct {
		name      string
		arguments map[string]any
		want      string
	}{
		{"old does not occur", map[string]any{"replacements": []map[string]string{{"old": "delta", "new": "x"}}},
			"The old text \"delta\" of replacement 1 occurs 0 times in the body of owner/shop#41. It must occur one time."},
		{"old occurs two times", map[string]any{"replacements": []map[string]string{{"old": "beta", "new": "x"}}},
			"The old text \"beta\" of replacement 1 occurs 2 times in the body of owner/shop#41. It must occur one time."},
		{"old is empty", map[string]any{"replacements": []map[string]string{{"old": "", "new": "x"}}},
			"The old text of replacement 1 is empty."},
		{"body and replacements", map[string]any{"body": "New", "replacements": []map[string]string{{"old": "alpha", "new": "x"}}},
			"Give no body with replacements."},
		{"none", map[string]any{"body": "", "replacements": []map[string]string{}},
			"Give at least one of title, body, replacements and images."},
		{"empty title only", map[string]any{"title": ""},
			"Give at least one of title, body, replacements and images."},
		{"refusal after a valid replacement", map[string]any{"replacements": []map[string]string{{"old": "alpha", "new": "beta"}, {"old": "beta", "new": "x"}}},
			"The old text \"beta\" of replacement 2 occurs 3 times in the body of owner/shop#41. It must occur one time."},
	} {
		arguments := map[string]any{"repository": "owner/shop", "n": 41}
		maps.Copy(arguments, c.arguments)
		if got := callTool("edit_issue_body", arguments); got != c.want {
			t.Errorf("%s: edit_issue_body = %q, want %q", c.name, got, c.want)
		}
		if body := storedBody(t, server, 41); body != original {
			t.Errorf("%s: issues.body = %q", c.name, body)
		}
		if _, gotGH := fake.Issue(shop, 41); gotGH != original {
			t.Errorf("%s: github body = %q", c.name, gotGH)
		}
		if got := bodyChanges(t, server); got != changes {
			t.Errorf("%s: outgoing body changes = %d, want %d", c.name, got, changes)
		}
	}
}

func storedTitle(t *testing.T, server *testserver.Server) string {
	t.Helper()
	var title string
	_ = server.DB.QueryRow("SELECT title FROM issues WHERE repository = ? AND number = 41", shop).Scan(&title)
	return title
}

func TestEditIssueBodyWithOnlyATitleChangesTheTitleAndKeepsTheBody(t *testing.T) {
	t.Parallel()
	server, fake, callTool := editBodyServer(t, "Keep this body.")

	got := callTool("edit_issue_body", map[string]any{"repository": "owner/shop", "n": 41, "title": "Plan table v2"})

	if got != "Changed the title of owner/shop#41." {
		t.Errorf("edit_issue_body = %q", got)
	}
	if title := storedTitle(t, server); title != "Plan table v2" {
		t.Errorf("issues.title = %q", title)
	}
	if body := storedBody(t, server, 41); body != "Keep this body." {
		t.Errorf("issues.body = %q", body)
	}
	if gotTitle, gotBody := fake.Issue(shop, 41); gotTitle != "Plan table v2" || gotBody != "Keep this body." {
		t.Errorf("github title = %q, body = %q", gotTitle, gotBody)
	}
	if got := bodyChanges(t, server); got != 0 {
		t.Errorf("outgoing body changes = %d", got)
	}
}

func TestEditIssueBodyWithATitleAndReplacementsChangesBoth(t *testing.T) {
	t.Parallel()
	server, fake, callTool := editBodyServer(t, "Price: 5\nUnit: cents")

	got := callTool("edit_issue_body", map[string]any{"repository": "owner/shop", "n": 41, "title": "Plan prices", "replacements": []map[string]string{
		{"old": "Price: 5", "new": "Price: 7"},
	}})

	if got != "Changed the title and the body of owner/shop#41." {
		t.Errorf("edit_issue_body = %q", got)
	}
	if title := storedTitle(t, server); title != "Plan prices" {
		t.Errorf("issues.title = %q", title)
	}
	want := "Price: 7\nUnit: cents"
	if body := storedBody(t, server, 41); body != want {
		t.Errorf("issues.body = %q", body)
	}
	if gotTitle, gotBody := fake.Issue(shop, 41); gotTitle != "Plan prices" || gotBody != want+"\n\n"+chatLink {
		t.Errorf("github title = %q, body = %q", gotTitle, gotBody)
	}
}

func TestEditIssueBodyWithARefusedReplacementChangesNoTitle(t *testing.T) {
	t.Parallel()
	const original = "Price: 5"
	server, fake, callTool := editBodyServer(t, original)

	got := callTool("edit_issue_body", map[string]any{"repository": "owner/shop", "n": 41, "title": "Plan prices", "replacements": []map[string]string{
		{"old": "delta", "new": "x"},
	}})

	want := "The old text \"delta\" of replacement 1 occurs 0 times in the body of owner/shop#41. It must occur one time."
	if got != want {
		t.Errorf("edit_issue_body = %q, want %q", got, want)
	}
	if title := storedTitle(t, server); title != "Plan table" {
		t.Errorf("issues.title = %q", title)
	}
	if body := storedBody(t, server, 41); body != original {
		t.Errorf("issues.body = %q", body)
	}
	if gotTitle, gotBody := fake.Issue(shop, 41); gotTitle != "Plan table" || gotBody != original {
		t.Errorf("github title = %q, body = %q", gotTitle, gotBody)
	}
	var changes int
	if err := server.DB.QueryRow("SELECT count(*) FROM outgoing_changes WHERE field = 'title'").Scan(&changes); err != nil {
		t.Fatal(err)
	}
	if changes != 0 {
		t.Errorf("outgoing title changes = %d", changes)
	}
}

func TestEditIssueBodyKeepsTheNewTitleAcrossLaterPolls(t *testing.T) {
	t.Parallel()
	server, fake, callTool := editBodyServer(t, "Body.")

	callTool("edit_issue_body", map[string]any{"repository": "owner/shop", "n": 41, "title": "Plan table v2"})
	waitForPolls(t, fake)
	before := fake.NotModifiedCount()
	testkit.WaitFor(t, func() bool { return fake.NotModifiedCount() > before })

	if title := storedTitle(t, server); title != "Plan table v2" {
		t.Errorf("issues.title = %q", title)
	}
	if gotTitle, _ := fake.Issue(shop, 41); gotTitle != "Plan table v2" {
		t.Errorf("github title = %q", gotTitle)
	}
}

func TestEditIssueBodyTellsABodyThatGitHubTookWhenItRefusesTheTitle(t *testing.T) {
	t.Parallel()
	server, fake, callTool := editBodyServer(t, "Old body.")

	got := callTool("edit_issue_body", map[string]any{"repository": "owner/shop", "n": 41, "title": strings.Repeat("T", 257), "body": "New body."})

	if want := "Changed the body of owner/shop#41. GitHub refused the title."; got != want {
		t.Errorf("edit_issue_body = %q, want %q", got, want)
	}
	if body := storedBody(t, server, 41); body != "New body." {
		t.Errorf("issues.body = %q", body)
	}
	if gotTitle, gotBody := fake.Issue(shop, 41); gotTitle != "Plan table" || gotBody != "New body.\n\n"+chatLink {
		t.Errorf("github title = %q, body = %q", gotTitle, gotBody)
	}
}

func TestEditIssueBodyRefusesACallWhoseOnlyTitleGitHubRefuses(t *testing.T) {
	t.Parallel()
	_, _, callTool := editBodyServer(t, "Body.")

	got := callTool("edit_issue_body", map[string]any{"repository": "owner/shop", "n": 41, "title": strings.Repeat("T", 257)})

	if want := "GitHub refused the title."; got != want {
		t.Errorf("edit_issue_body = %q, want %q", got, want)
	}
}
