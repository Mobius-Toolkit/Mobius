package engine_test

import (
	"context"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/api"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

// goSocketPost posts body to path of the internal API of the Go host on a Unix socket, as the Bun server program does,
// and gives the status.
func goSocketPost(t *testing.T, server *testserver.Server, path, body string) int {
	t.Helper()
	dir, err := os.MkdirTemp("", "go")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	socket := filepath.Join(dir, "go.sock")
	stop, err := api.ServeGoSocket(server.Engine, socket)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(stop)
	client := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socket)
	}}}
	t.Cleanup(client.CloseIdleConnections)
	request, err := http.NewRequestWithContext(t.Context(), http.MethodPost, "http://go"+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	reply, err := client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = reply.Body.Close() }()
	if _, err := io.Copy(io.Discard, reply.Body); err != nil {
		t.Fatal(err)
	}
	return reply.StatusCode
}

func TestThePublishRouteOfTheGoSocketPublishesTheWorkstreams(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), usageTurn)
	changes, stop := server.Engine.Listen()
	defer stop()

	status := goSocketPost(t, server, "/internal/publish", `{"workstreams":true}`)

	if status != http.StatusNoContent {
		t.Fatalf("status = %d", status)
	}
	for {
		select {
		case change := <-changes:
			if change.Workstreams {
				return
			}
		case <-time.After(time.Minute):
			t.Fatal("no change of the Workstreams")
		}
	}
}

func TestTheRecordsRouteOfTheGoSocketAddsTheRecordLineWithItsLinksToTheChat(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), usageTurn)
	body := `{"text":"You added the MCP server files.","chats":[{"organization":"owner","repository":"","workstream":0}],` +
		`"links":[{"text":"files","kind":"mcp_server","repository":"","number":0,"name":"files"}]}`

	status := goSocketPost(t, server, "/internal/records", body)

	if status != http.StatusNoContent {
		t.Fatalf("status = %d", status)
	}
	requireLinkedRecords(t, server, coordinatorChat, linkedRecord{
		"You added the MCP server files.",
		[]apiLink{{Text: "files", Kind: "mcp_server", Name: "files"}},
	})
}

func TestTheGoSocketRefusesABodyThatIsNotValidAndAddsNoRecord(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), usageTurn)

	status := goSocketPost(t, server, "/internal/records", `{"text":`)

	if status != http.StatusBadRequest {
		t.Fatalf("status = %d", status)
	}
	if records := linkedRecords(t, server, coordinatorChat); len(records) != 0 {
		t.Errorf("records = %+v, want none", records)
	}
}

func TestTheRecordsRouteOfTheGoSocketAddsTheRecordLineToTheChatOfEachOrganization(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), usageTurn)
	body := `{"text":"You resumed the Harness devin.","chats":[],"allOrganizations":true,` +
		`"links":[{"text":"devin","kind":"role","repository":"","number":0,"name":""}]}`

	status := goSocketPost(t, server, "/internal/records", body)

	if status != http.StatusNoContent {
		t.Fatalf("status = %d", status)
	}
	requireLinkedRecords(t, server, coordinatorChat, linkedRecord{
		"You resumed the Harness devin.",
		[]apiLink{{Text: "devin", Kind: "role"}},
	})
}

func TestTheChatMessageRouteOfTheGoSocketAddsAMessageOfMobiusToTheChat(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), usageTurn)

	status := goSocketPost(t, server, "/internal/chat-message", `{"organization":"owner","repository":"owner/shop","workstream":12,"text":"devin reached a usage limit."}`)

	if status != http.StatusNoContent {
		t.Fatalf("status = %d", status)
	}
	if got := chatTexts(t, server, "Mobius"); !slices.Equal(got, []string{"devin reached a usage limit."}) {
		t.Errorf("Mobius chat messages = %q", got)
	}
}

func TestThePublishRouteOfTheGoSocketPublishesThePauses(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), usageTurn)
	changes, stop := server.Engine.Listen()
	defer stop()

	status := goSocketPost(t, server, "/internal/publish", `{"workstreams":false,"pauses":true}`)

	if status != http.StatusNoContent {
		t.Fatalf("status = %d", status)
	}
	for {
		select {
		case change := <-changes:
			if change.Pauses {
				return
			}
		case <-time.After(time.Minute):
			t.Fatal("no change of the pauses")
		}
	}
}
