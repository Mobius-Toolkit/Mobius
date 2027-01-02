package engine_test

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

const closed = "Workstream closed"

var closedComment = testkit.Comment{Author: "mobius-test[bot]", Body: closed}

type leadEvent struct {
	Workstream int64
	Kind       string
	Payload    string
	Delivered  bool
}

func leadEvents(t *testing.T, server *testserver.Server) []leadEvent {
	t.Helper()
	return query(t, server, func(rows *sql.Rows, e *leadEvent) error {
		return rows.Scan(&e.Workstream, &e.Kind, &e.Payload, &e.Delivered)
	}, "SELECT workstream, kind, payload, delivered_at IS NOT NULL FROM lead_events WHERE repository = ? ORDER BY id", shop)
}

// live tells if the task of #41 is live.
func live(t *testing.T, server *testserver.Server) bool {
	t.Helper()
	var count int
	if err := server.DB.QueryRow("SELECT count(*) FROM tasks WHERE repository = ? AND issue = 41 AND state <> 'ended'", shop).Scan(&count); err != nil {
		t.Fatal(err)
	}
	return count > 0
}

// addLiveTask adds the Workstream #12 with the task #41, the label mobius:working of #41, and the open pull request #45.
func addLiveTask(fake *testkit.FakeGitHub) {
	addWorkstream(fake)
	fake.AddLabel(shop, 41, "mobius:working", "mobius-test[bot]")
	fake.AddPullRequest(shop, 45, "Add plan model")
}

// startWithLiveTask starts a server with the live task of #41 and its pull request #45.
func startWithLiveTask(t *testing.T, fake *testkit.FakeGitHub) *testserver.Server {
	t.Helper()
	server := startServer(t, fake, t.TempDir(), `INSERT INTO tasks (repository, workstream_repository, issue, workstream, state, dispatched_at, pull_request)
		VALUES ('owner/shop', 'owner/shop', 41, 12, 'working', '2026-10-04T10:00:00Z', 45)`)
	server.WaitForFirstPoll(t, shop)
	return server
}

var wontDoComment = testkit.Comment{Author: "mobius-test[bot]", Body: `The Workstream #12 closed as "won't do".`}

type closureItem struct {
	Kind       string `json:"kind"`
	Repository string `json:"repository"`
	Number     int64  `json:"number"`
	Title      string `json:"title"`
	URL        string `json:"url"`
}

func closure(t *testing.T, server *testserver.Server) []closureItem {
	t.Helper()
	status, text := send(t, server, http.MethodGet, "/api/workstreams/owner/shop/12/closure", "")
	var body struct {
		Data []closureItem `json:"data"`
	}
	if err := json.Unmarshal([]byte(text), &body); status != http.StatusOK || err != nil {
		t.Fatalf("closure: status %d, %v: %s", status, err, text)
	}
	return body.Data
}

func closeWontDo(t *testing.T, server *testserver.Server, number int64) (int, string) {
	t.Helper()
	return send(t, server, http.MethodPost, "/api/workstreams/owner/shop/"+itoa(number)+"/close", "")
}

func unchanged(t *testing.T, fake *testkit.FakeGitHub, repository string, number int64, state string) {
	t.Helper()
	if got, _ := fake.State(repository, number); got != state {
		t.Errorf("state of %s#%d = %s", repository, number, got)
	}
	if comments := fake.Comments(repository, number); len(comments) != 0 {
		t.Errorf("comments of %s#%d = %v", repository, number, comments)
	}
}

const closeIssuePattern = "PATCH /repos/{owner}/{repo}/issues/{number}"

// startClose sends the "won't do" close of #12 in a goroutine, and gives the channel of its status.
func startClose(t *testing.T, server *testserver.Server) <-chan int {
	t.Helper()
	statuses := make(chan int, 1)
	go func() {
		status, _ := closeWontDo(t, server, 12)
		statuses <- status
	}()
	return statuses
}
