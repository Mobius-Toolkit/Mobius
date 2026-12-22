package engine_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

const (
	headerValue = "Bearer header-secret-7f3a"
	envValue    = "env-secret-91bc"
)

// sentServer is a server of the mcpServers of a session/new request.
type sentServer struct {
	Type    string
	Name    string
	URL     string
	Command string
	Args    []string
	Headers []engine.McpPair
	Env     []engine.McpPair
}

// sentServers gives the mcpServers of the last session/new request that a fake agent of dataDir got.
func sentServers(t *testing.T, dataDir string) []sentServer {
	t.Helper()
	return readSentServers(t, filepath.Join(dataDir, "harnesses", "mcp_servers"))
}

func readSentServers(t *testing.T, file string) []sentServer {
	t.Helper()
	text, err := os.ReadFile(filepath.Clean(file))
	if err != nil {
		t.Fatal(err)
	}
	var servers []sentServer
	if err := json.Unmarshal(text, &servers); err != nil {
		t.Fatal(err)
	}
	return servers
}

func serverNames(servers []sentServer) []string {
	var names []string
	for _, server := range servers {
		names = append(names, server.Name)
	}
	return names
}

// fakeBun is the internal route of the Bun server program that gives the servers of an Operator.
type fakeBun struct {
	mu       sync.Mutex
	requests []string
	status   int
	answer   string
}

func (f *fakeBun) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.requests)
}

// serveBunServers makes the engine of server ask a fake Bun server program for the servers of an Operator. The program
// answers with servers, or with status and answer when status is not 0. It sends each other request to the Bun server
// program of the server.
func serveBunServers(t *testing.T, server *testserver.Server, servers []engine.McpServer) *fakeBun {
	t.Helper()
	body, err := json.Marshal(map[string]any{"servers": servers})
	if err != nil {
		t.Fatal(err)
	}
	fake := &fakeBun{status: http.StatusOK, answer: string(body)}
	dir, err := os.MkdirTemp("", "bun")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	socket := filepath.Join(dir, "bun.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /internal/operator-mcp-servers", func(w http.ResponseWriter, r *http.Request) {
		request, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
		}
		fake.mu.Lock()
		fake.requests = append(fake.requests, string(request))
		status, answer := fake.status, fake.answer
		fake.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, answer)
	})
	mux.Handle("/", &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.Out.URL.Scheme, r.Out.URL.Host = "http", "bun"
		},
		Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", server.BunSocket)
		}},
		FlushInterval: -1,
	})
	bunServer := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go func() { _ = bunServer.Serve(listener) }()
	t.Cleanup(func() { _ = bunServer.Close() })
	server.Engine.SetBunSocket(socket)
	return fake
}

// bunServers are the servers that the Bun server program gives for the Workstream #12: the http server "makeadir" and the
// stdio server "files".
var bunServers = []engine.McpServer{
	{
		Name: "makeadir", Kind: "http", URL: "https://makeadir.example.com/mcp",
		Headers: []engine.McpPair{{Name: "Authorization", Value: headerValue}}, Args: []string{}, Env: []engine.McpPair{},
	},
	{
		Name: "files", Kind: "stdio", Command: "files-server", Args: []string{"--root", "/data"}, Headers: []engine.McpPair{},
		Env: []engine.McpPair{{Name: "KEY", Value: envValue}},
	},
}

// selectServers selects a server of the organization for the Workstream #12, as the Bun server program stores it.
func selectServers(t *testing.T, server *testserver.Server) {
	t.Helper()
	result, err := server.DB.Exec(`INSERT INTO mcp_servers (organization, name, kind, url, headers, command, args, env, updated_at)
		VALUES ('owner', 'files', 'stdio', '', '[]', 'files-server', '[]', '[]', '2026-12-01T10:00:00Z')`)
	if err != nil {
		t.Fatal(err)
	}
	id, err := result.LastInsertId()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := server.DB.Exec("INSERT INTO workstream_mcp_servers (repository, workstream, server) VALUES (?, 12, ?)", shop, id); err != nil {
		t.Fatal(err)
	}
}

func TestAnOperatorGetsTheServersOfTheBunProgramAfterMobius(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := connectOperator(t, fake, operatorLead+operatorWork)
	selectServers(t, server)
	bun := serveBunServers(t, server, bunServers)

	sendChat(t, server, leadChat, "Start the operator.")

	endedOperators(t, server, 1)
	servers := sentServers(t, dataDir)
	if want := []string{"mobius", "makeadir", "files"}; !slices.Equal(serverNames(servers), want) {
		t.Fatalf("servers = %+v, want %v", servers, want)
	}
	site, files := servers[1], servers[2]
	if site.Type != "http" || site.URL != "https://makeadir.example.com/mcp" || !slices.Equal(site.Headers, []engine.McpPair{{Name: "Authorization", Value: headerValue}}) {
		t.Errorf("makeadir = %+v", site)
	}
	if files.Command != "files-server" || !slices.Equal(files.Args, []string{"--root", "/data"}) || !slices.Equal(files.Env, []engine.McpPair{{Name: "KEY", Value: envValue}}) {
		t.Errorf("files = %+v", files)
	}
	if bun.count() != 1 || bun.requests[0] != `{"repository":"owner/shop","workstream":12}` {
		t.Errorf("requests = %q, want one for owner/shop #12", bun.requests)
	}
}

func TestAnOperatorOfAWorkstreamWithNoSelectionGetsOnlyMobiusAndMakesNoBunCall(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := connectOperator(t, fake, operatorLead+operatorWork)
	bun := serveBunServers(t, server, bunServers)

	sendChat(t, server, leadChat, "Start the operator.")

	endedOperators(t, server, 1)
	if names := serverNames(sentServers(t, dataDir)); !slices.Equal(names, []string{"mobius"}) {
		t.Errorf("servers = %v", names)
	}
	if bun.count() != 0 {
		t.Errorf("requests = %q, want none", bun.requests)
	}
}

func TestTheNextOperatorGetsTheSelectionThatTheOwnerChanged(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := connectOperator(t, fake, operatorLead+operatorWork)
	selectServers(t, server)
	bun := serveBunServers(t, server, bunServers)
	sendChat(t, server, leadChat, "Start the operator.")
	endedOperators(t, server, 1)
	if names := serverNames(sentServers(t, dataDir)); !slices.Equal(names, []string{"mobius", "makeadir", "files"}) {
		t.Fatalf("servers of the first Operator = %v", names)
	}
	if _, err := server.DB.Exec("DELETE FROM workstream_mcp_servers"); err != nil {
		t.Fatal(err)
	}

	sendChat(t, server, leadChat, "Start the operator.")

	endedOperators(t, server, 2)
	if names := serverNames(sentServers(t, dataDir)); !slices.Equal(names, []string{"mobius"}) {
		t.Errorf("servers = %v", names)
	}
	if bun.count() != 1 {
		t.Errorf("requests = %q, want only the first", bun.requests)
	}
}

func TestAnOperatorDoesNotStartWhenTheBunProgramRefusesTheServers(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectOperator(t, fake, operatorLead+operatorWork)
	selectServers(t, server)
	bun := serveBunServers(t, server, nil)
	const reason = "the MCP server files needs a new Connect: The authorization server refused the refresh token."
	bun.mu.Lock()
	bun.status, bun.answer = http.StatusUnprocessableEntity, `{"error":"`+reason+`"}`
	bun.mu.Unlock()

	sendChat(t, server, leadChat, "Start the operator.")

	session := endedOperators(t, server, 1)[0]
	if session.EndReason.String != "failed" {
		t.Errorf("session = %+v", session)
	}
	waitForLeadPrompt(t, server, fmt.Sprintf("Report of the Operator %d:\n\nThe Operator %d failed: %s", session.ID, session.ID, reason))
}

func TestALeadAndAResearcherOfAWorkstreamWithSelectedServersGetOnlyMobius(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := connectResearcher(t, fake, `
[[prompts]]
when = "# Researcher message"
reply = ["I have the report."]

[[prompts]]
when = "Start the researcher"
call = { tool = "start_researcher", arguments = { repository = "owner/shop", question = "Where are the plans?" } }

[[prompts]]
when = "Ping"
reply = ["Pong"]
`, quickResearcher)
	selectServers(t, server)
	bun := serveBunServers(t, server, bunServers)

	sendChat(t, server, leadChat, "Ping")
	sendChat(t, server, leadChat, "Start the researcher.")
	testkit.WaitFor(t, func() bool {
		sessions := roleSessions(t, server, engine.ResearcherRole)
		return len(sessions) == 1 && sessions[0].EndReason.Valid && len(chatSessions(t, server, leadChat, engine.LeadRole)) > 0
	})

	files, err := filepath.Glob(filepath.Join(dataDir, "harnesses", "mcp_servers.*"))
	if err != nil {
		t.Fatal(err)
	}
	if len(files) < 2 {
		t.Fatalf("files = %v, want one for the Lead and one for the Researcher", files)
	}
	for _, file := range files {
		if names := serverNames(readSentServers(t, file)); !slices.Equal(names, []string{"mobius"}) {
			t.Errorf("%s: servers = %v", filepath.Base(file), names)
		}
	}
	if bun.count() != 0 {
		t.Errorf("requests = %q, want none", bun.requests)
	}
}

func TestTheTranscriptAndTheReportOfAnOperatorHaveNoHeaderValueAndNoEnvValue(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := connectOperator(t, fake, operatorLead+operatorWork)
	selectServers(t, server)
	serveBunServers(t, server, bunServers)

	sendChat(t, server, leadChat, "Start the operator.")

	session := endedOperators(t, server, 1)[0]
	if got := sentServers(t, dataDir); len(got) != 3 {
		t.Fatalf("servers = %+v", got)
	}
	waitForLeadPrompt(t, server, "Report of the Operator")
	var texts []string
	for _, line := range transcript(t, server, session.ID) {
		texts = append(texts, line.Text, line.Body, line.Raw)
	}
	texts = append(texts, leadPrompts(t, server)...)
	for _, text := range texts {
		for _, secret := range []string{headerValue, envValue} {
			if strings.Contains(text, secret) {
				t.Errorf("%s is in %s", secret, text)
			}
		}
	}
}
