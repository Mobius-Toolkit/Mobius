// Package testserver starts the Mobius server for a test.
package testserver

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/api"
	"github.com/Mobius-Toolkit/Mobius/internal/auth"
	"github.com/Mobius-Toolkit/Mobius/internal/bun"
	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/runner"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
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
	// BunSocket is the Unix socket of the Bun server program.
	BunSocket string
	stop      func()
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
lead_warm_timeout = "1ms"
lead_warm_limit = "1ms"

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
	// The path of a Unix socket has a limit of about 100 bytes, and the data directory of a test can be longer.
	socketDir, err := os.MkdirTemp("", "mb")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(socketDir) })
	harnessPath := filepath.Join(dataDir, "harnesses") + string(filepath.ListSeparator) + agentFreePath()
	socket := bunSocket(socketDir)
	mcpMux := http.NewServeMux()
	api.AgentRoutes(mcpMux, socket, nil)
	agents := httptest.NewServer(mcpMux)
	t.Cleanup(agents.Close)
	e := engine.New(db, gh, cfg, engine.Agents{
		Addr: strings.TrimPrefix(agents.URL, "http://"),
		Path: harnessPath,
	})
	// The engine starts the sessions that it recovers, so the Bun server program runs before the engine does.
	e.SetBunSocket(socket)
	startBun(t, e, cfg, socketDir, githubURL, runner.AgentPath(dataDir, harnessPath))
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
	api.Routes(mux, queries, a, gh, e, bunSocket(socketDir))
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
	return &Server{URL: server.URL, DB: db, Client: client, Engine: e, Mux: mux, BunSocket: bunSocket(socketDir), stop: stop}
}

func bunSocket(socketDir string) string {
	return filepath.Join(socketDir, "bun.sock")
}

// scriptMode makes the script of devBun executable.
const scriptMode = 0o700

// devBun gives a script that runs the source of the Bun server program with bun, for a test that has no MOBIUS_BUN.
func devBun(t testing.TB) string {
	t.Helper()
	_, file, _, _ := runtime.Caller(0)
	main := filepath.Join(filepath.Dir(file), "..", "..", "..", "server", "src", "main.ts")
	script := filepath.Join(os.TempDir(), fmt.Sprintf("mobius-bun-dev-%x", sha256.Sum256([]byte(main))))
	text := fmt.Sprintf("#!/bin/sh\nexec bun run %q\n", main)
	if current, err := os.ReadFile(filepath.Clean(script)); err == nil && string(current) == text {
		return script
	}
	temporary, err := os.CreateTemp(os.TempDir(), "mobius-bun-dev-")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := temporary.WriteString(text); err != nil {
		t.Fatal(err)
	}
	if err := temporary.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(temporary.Name(), scriptMode); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(temporary.Name(), script); err != nil {
		t.Fatal(err)
	}
	return script
}

// startBun starts the Bun server program that MOBIUS_BUN names, or the source of the program when MOBIUS_BUN is empty,
// with the database and the socket that the routes of the server use, the GitHub API at githubURL, the ui_url and the
// poll interval and Housekeeper interval of cfg, the PATH agentPath for the agents, and the internal API of server on
// go.sock, and waits until it answers. The program finds whisper-server only in the directory harnesses of the data
// directory and listens for it on free addresses, so a test never starts a real whisper-server or reads the addresses
// of the running Mobius. The program stops at the end of the test.
func startBun(t testing.TB, e *engine.Engine, cfg *config.Config, socketDir, githubURL, agentPath string) {
	t.Helper()
	dataDir := cfg.DataDir
	path := os.Getenv("MOBIUS_BUN")
	if path == "" {
		path = devBun(t)
	}
	goSocket := filepath.Join(socketDir, "go.sock")
	stopGoSocket, err := api.ServeGoSocket(e, goSocket)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(stopGoSocket)
	rolesEnv, err := bun.RolesEnv(cfg.Roles)
	if err != nil {
		t.Fatal(err)
	}
	trustedUsersEnv, err := bun.StringListEnv("MOBIUS_TRUSTED_USERS", cfg.TrustedUsers)
	if err != nil {
		t.Fatal(err)
	}
	trustedBotsEnv, err := bun.StringListEnv("MOBIUS_TRUSTED_BOTS", cfg.TrustedBots)
	if err != nil {
		t.Fatal(err)
	}
	program, err := bun.Start(path, filepath.Join(dataDir, "mobius.db"), bunSocket(socketDir), githubURL, agentPath,
		cfg.PollInterval, cfg.HousekeeperInterval, "", "MOBIUS_WHISPER_ADDRESS="+testkit.FreeAddress(t), "MOBIUS_WHISPER_DRAFT_ADDRESS="+testkit.FreeAddress(t),
		"MOBIUS_GO_SOCKET="+goSocket, "MOBIUS_UI_URL="+cfg.UIURL,
		"MOBIUS_GIT_LOW_SPEED_LIMIT="+strconv.Itoa(runner.LowSpeedLimit), "MOBIUS_GIT_LOW_SPEED_TIME="+strconv.Itoa(runner.LowSpeedTime), "MOBIUS_LOAD_AVERAGE=0", "MOBIUS_CHECK_GAP_SECONDS=0", rolesEnv, trustedUsersEnv, trustedBotsEnv)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(program.Stop)
	client := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", bunSocket(socketDir))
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

// SaveMemory writes text to the memory file of the repository with the name file, and adds a version with author and
// reason, as the Bun server does.
func (s *Server) SaveMemory(ctx context.Context, repository, file, author, reason, text string) error {
	var databaseFile string
	if err := s.DB.QueryRowContext(ctx, "SELECT file FROM pragma_database_list WHERE name = 'main'").Scan(&databaseFile); err != nil {
		return err
	}
	target := filepath.Join(filepath.Dir(databaseFile), "memory", repository+".md")
	if file != "shared" {
		target = filepath.Join(filepath.Dir(databaseFile), "memory", repository, file+".md")
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o750); err != nil {
		return err
	}
	if err := os.WriteFile(target, []byte(text), 0o600); err != nil {
		return err
	}
	_, err := s.DB.ExecContext(ctx, `INSERT INTO memory_versions (repository, file, time, author, reason, text)
		VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?, ?, ?)`, repository, file, author, reason, text)
	return err
}
