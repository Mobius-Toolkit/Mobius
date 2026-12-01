// Package testserver starts the Mobius server for a test.
package testserver

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/api"
	"github.com/Mobius-Toolkit/Mobius/internal/auth"
	"github.com/Mobius-Toolkit/Mobius/internal/bun"
	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/mcp"
	"github.com/Mobius-Toolkit/Mobius/internal/runner"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/voice"
)

// Password is the access password of each server under test.
const Password = "correct horse"

// TrustedUser is the one trusted user of each server under test.
const TrustedUser = "owner"

// Server is a Mobius server under test.
type Server struct {
	URL string
	DB  *sql.DB
	// Client has the cookie of a device login.
	Client *http.Client
	Engine *engine.Engine
	// Mux has the API routes. The server serves it.
	Mux *http.ServeMux
	// Whisper and Draft are the converters of the server. They look for whisper-server only in the directory harnesses
	// of the data directory, and they download their models from Model.
	Whisper *voice.Whisper
	Draft   *voice.Whisper
	Model   *testkit.FakeModel

	stop func()
}

// reviewedHeadTrigger keeps reviewed_head of each task NULL, so each task gets the approval of the Lead.
const reviewedHeadTrigger = "keep_reviewed_head_null"

// ApproveReviewedHeads lets Mobius approve a head that the Reviewer approved, with no Lead turn.
func (s *Server) ApproveReviewedHeads(t testing.TB) {
	t.Helper()
	if _, err := s.DB.Exec("DROP TRIGGER " + reviewedHeadTrigger); err != nil {
		t.Fatal(err)
	}
}

// Stop stops the engine of the server and waits for its end. The database stays open.
func (s *Server) Stop() {
	s.stop()
}

// Config gives the config of a server under test with the data in dataDir: the access password Password, the
// trusted user TrustedUser, a poll each 50 ms, a review quiet period of 100 ms, a Lead that closes after 300 ms with no
// work, and a binding for each Role.
func Config(t testing.TB, dataDir string) *config.Config {
	t.Helper()
	cfg, err := config.Parse(fmt.Appendf(nil, `
access_password = %q
trusted_users = [%q]
data_dir = %q
poll_interval = "50ms"
review_quiet_period = "100ms"
lead_idle_timeout = "300ms"

[roles]
lead        = { harness = "claude-code", model = "opus",    effort = "high" }
coordinator = { harness = "claude-code", model = "sonnet",  effort = "medium" }
triager     = { harness = "claude-code", model = "sonnet",  effort = "medium" }
implementer = { harness = "devin",       model = "swe-1.5", effort = "high" }
researcher  = { harness = "antigravity", model = "gemini-3-pro" }
reviewer    = { harness = "claude-code", model = "opus",    effort = "high" }
judge       = { harness = "claude-code", model = "haiku",   effort = "low" }
curator     = { harness = "antigravity", model = "gemini-3-pro" }
diagnoser   = { harness = "claude-code", model = "sonnet",  effort = "low" }
operator    = { harness = "claude-code", model = "sonnet",  effort = "medium" }
`, Password, TrustedUser, dataDir))
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}

// Start starts a Mobius server with the config of Config, the GitHub at githubURL (the API and the web pages), and logs in.
// The server stops at the end of the test.
func Start(t testing.TB, dataDir, githubURL string) *Server {
	t.Helper()
	return StartWith(t, Config(t, dataDir), githubURL)
}

// StartWith starts a Mobius server with cfg and the GitHub at githubURL (the API and the web pages), and logs in.
// The server stops at the end of the test.
//
// The converters of voice recordings get a fake model server and a free address, and they find whisper-server only in
// the directory harnesses, so a test never downloads a real model or starts a real whisper-server.
//
// The agents run with the Harness commands in the directory harnesses of the data directory and then on the PATH
// of the test with no directory that has a Harness command, so a test never starts a real agent. The agents reach
// the Mobius MCP server over plain HTTP.
//
// The Owner dismissed the items of the missing Workstreams of the organization owner, so they take no Inbox id.
func StartWith(t testing.TB, cfg *config.Config, githubURL string) *Server {
	t.Helper()
	return start(t, cfg, githubURL, true)
}

// StartKeepingMissingItems is StartWith, and the check adds the items of the missing Workstreams of the organization
// owner.
func StartKeepingMissingItems(t testing.TB, cfg *config.Config, githubURL string) *Server {
	t.Helper()
	return start(t, cfg, githubURL, false)
}

func start(t testing.TB, cfg *config.Config, githubURL string, dismissMissing bool) *Server {
	t.Helper()
	dataDir := cfg.DataDir
	db, err := store.Open(t.Context(), filepath.Join(dataDir, "mobius.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if _, err := db.Exec("CREATE TRIGGER IF NOT EXISTS " + reviewedHeadTrigger + " AFTER UPDATE OF reviewed_head ON tasks BEGIN UPDATE tasks SET reviewed_head = NULL WHERE id = NEW.id; END"); err != nil {
		t.Fatal(err)
	}
	if dismissMissing {
		_, err := db.Exec("INSERT OR IGNORE INTO missing_workstream_dismissals (organization, kind) VALUES ('owner', 'missing maintenance'), ('owner', 'missing skills')")
		if err != nil {
			t.Fatal(err)
		}
	}
	queries := store.New(db)
	a, err := auth.Start(t.Context(), queries, Password)
	if err != nil {
		t.Fatal(err)
	}
	gh, err := github.New(queries, githubURL, githubURL, []string{TrustedUser})
	if err != nil {
		t.Fatal(err)
	}
	if err := runner.Prepare(dataDir); err != nil {
		t.Fatal(err)
	}
	mcpServer := mcp.New()
	mcpMux := http.NewServeMux()
	mcpServer.Register(mcpMux)
	agents := httptest.NewServer(mcpMux)
	t.Cleanup(agents.Close)
	e := engine.New(db, gh, cfg, engine.Agents{
		MCP:  mcpServer,
		Addr: strings.TrimPrefix(agents.URL, "http://"),
		Path: filepath.Join(dataDir, "harnesses") + string(filepath.ListSeparator) + agentFreePath(),
	})
	if err := e.Recover(t.Context()); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	stopped := make(chan struct{})
	go func() {
		e.Run(ctx)
		close(stopped)
	}()
	stop := func() {
		cancel()
		<-stopped
	}
	t.Cleanup(stop)
	mux := http.NewServeMux()
	model := testkit.NewFakeModel(t)
	whisper := voice.New(dataDir, filepath.Join(dataDir, "harnesses"))
	whisper.ModelURL = model.URL
	whisper.VADModelURL = model.URL
	whisper.Address = testkit.FreeAddress(t)
	draft := voice.NewDraft(dataDir, filepath.Join(dataDir, "harnesses"))
	draft.ModelURL = model.URL
	draft.VADModelURL = model.URL
	draft.Address = testkit.FreeAddress(t)
	recordings := voice.NewRecordings(whisper, draft)
	t.Cleanup(recordings.Stop)
	api.Routes(mux, queries, a, gh, e, recordings, bunSocket(dataDir))
	// The session cookie is Secure, and a cookie jar sends a Secure cookie only over HTTPS.
	server := httptest.NewTLSServer(mux)
	t.Cleanup(server.Close)
	client := server.Client()
	client.Jar, err = cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	response, err := client.Post(server.URL+"/api/login", "application/json", strings.NewReader(`{"password":"`+Password+`"}`))
	if err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	if response.StatusCode != http.StatusNoContent {
		t.Fatalf("login: status %d", response.StatusCode)
	}
	return &Server{URL: server.URL, DB: db, Client: client, Engine: e, Mux: mux, Whisper: whisper, Draft: draft, Model: model, stop: stop}
}

func bunSocket(dataDir string) string {
	return filepath.Join(dataDir, "bun.sock")
}

// StartBun starts the Bun server program that MOBIUS_BUN names, with the database and the socket that the routes of the
// server use, the GitHub API at githubURL and the poll interval of cfg, and waits until it answers. A server of Start
// has no Bun server program, so its routes below /api/usage answer 502. The program stops at the end of the test.
func StartBun(t testing.TB, cfg *config.Config, githubURL string) {
	t.Helper()
	dataDir := cfg.DataDir
	path, err := bun.Path()
	if err != nil {
		t.Fatal(err)
	}
	program, err := bun.Start(path, filepath.Join(dataDir, "mobius.db"), bunSocket(dataDir), githubURL, cfg.PollInterval)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(program.Stop)
	client := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", bunSocket(dataDir))
		},
	}}
	testkit.WaitFor(t, func() bool {
		response, err := client.Get("http://bun/internal/health")
		if err != nil {
			return false
		}
		_ = response.Body.Close()
		return response.StatusCode == http.StatusOK
	})
}

// agentFreePath gives the PATH of the test with no directory that has a Harness command.
func agentFreePath() string {
	var programs []string
	for _, harness := range config.Harnesses {
		programs = append(programs, runner.Program(harness))
	}
	var dirs []string
	for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
		if len(runner.Missing(dir, programs...)) == len(programs) {
			dirs = append(dirs, dir)
		}
	}
	return strings.Join(dirs, string(filepath.ListSeparator))
}

// WaitForFirstPoll waits for the end of the first poll of repository. The first poll
// hands the lost tasks to a human, and stores the `since` cursor of the issues endpoint at its end.
// A test that changes an issue before this end races with the first poll.
func (s *Server) WaitForFirstPoll(t testing.TB, repository string) {
	t.Helper()
	testkit.WaitFor(t, func() bool {
		var since sql.NullString
		err := s.DB.QueryRow("SELECT since FROM sync_cursors WHERE repository = ? AND endpoint = 'issues'", repository).Scan(&since)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			t.Fatal(err)
		}
		return since.Valid
	})
}
