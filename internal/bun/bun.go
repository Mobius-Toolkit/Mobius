// Package bun runs the Bun server program next to the Mobius server.
package bun

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync/atomic"
	"syscall"
	"time"
)

// Program is the file name of the Bun server program. It is in the directory of the Mobius program.
const Program = "mobius-bun"

const (
	restartDelay = time.Second
	// stopWait is the time between the SIGTERM and the SIGKILL to the program.
	stopWait           = 10 * time.Second
	healthPollInterval = 50 * time.Millisecond
	healthTimeout      = 5 * time.Second
)

// Path gives the path of the Bun server program: the value of MOBIUS_BUN, or else Program in the directory of this
// program.
func Path() (string, error) {
	if path := os.Getenv("MOBIUS_BUN"); path != "" {
		return path, nil
	}
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	if exe, err = filepath.EvalSymlinks(exe); err != nil {
		return "", err
	}
	return filepath.Join(filepath.Dir(exe), Program), nil
}

// Server is the running Bun server program.
type Server struct {
	cancel          context.CancelFunc
	done            chan struct{}
	expectedRelease string
	release         atomic.Pointer[string]
}

// Start starts the program at path with the database db, the socket socket, the GitHub API URL githubAPIURL, the PATH
// agentPath of the agent environment, the poll interval of the engine and the interval of the Housekeeper. release is
// the release tag of the Mobius program, or empty for a local build. extraEnv holds more environment entries
// "NAME=value" for the program. It starts the program again after each exit, until Stop. The program gets each interval
// in whole seconds.
func Start(path, db, socket, githubAPIURL, agentPath string, pollInterval, housekeeperInterval time.Duration, release string, extraEnv ...string) (*Server, error) {
	if _, err := os.Stat(path); err != nil {
		return nil, fmt.Errorf("the Bun server program: %w", err)
	}
	env := append(os.Environ(),
		"MOBIUS_DB="+db,
		"MOBIUS_SOCKET="+socket,
		"MOBIUS_GITHUB_API_URL="+githubAPIURL,
		"MOBIUS_AGENT_PATH="+agentPath,
		"MOBIUS_POLL_SECONDS="+strconv.FormatInt(int64(pollInterval/time.Second), 10),
		"MOBIUS_HOUSEKEEPER_SECONDS="+strconv.FormatInt(int64(housekeeperInterval/time.Second), 10),
	)
	env = append(env, extraEnv...)
	ctx, cancel := context.WithCancel(context.Background())
	s := &Server{cancel: cancel, done: make(chan struct{}), expectedRelease: release}
	go func() {
		defer close(s.done)
		s.restart(ctx, path, socket, env)
	}()
	return s, nil
}

// Release gives the release tag reported by the Bun server program, and tells whether the health endpoint has answered.
func (s *Server) Release() (string, bool) {
	p := s.release.Load()
	if p == nil {
		return "", false
	}
	return *p, true
}

// WaitReady holds until the health endpoint of the program has answered, or ctx ends.
func (s *Server) WaitReady(ctx context.Context) error {
	ticker := time.NewTicker(healthPollInterval)
	defer ticker.Stop()
	for {
		if _, ok := s.Release(); ok {
			return nil
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("wait for the Bun server program: %w", ctx.Err())
		case <-ticker.C:
		}
	}
}

// Stop sends SIGTERM to the program, and SIGKILL when it runs 10 seconds later. It waits until the program has ended.
func (s *Server) Stop() {
	s.cancel()
	<-s.done
}

// restart runs the program until ctx ends, and starts it again one second after each exit.
func (s *Server) restart(ctx context.Context, path, socket string, env []string) {
	for {
		err := s.run(ctx, path, socket, env)
		if ctx.Err() != nil {
			return
		}
		log.Printf("the Bun server program ended: %v", err)
		select {
		case <-ctx.Done():
			return
		case <-time.After(restartDelay):
		}
	}
}

func (s *Server) run(ctx context.Context, path, socket string, env []string) error {
	s.release.Store(nil)
	if err := os.Remove(socket); err != nil && !os.IsNotExist(err) {
		return err
	}
	cmd := exec.CommandContext(ctx, path)
	cmd.Env = env
	output := &lineLog{}
	cmd.Stdout, cmd.Stderr = output, output
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	cmd.WaitDelay = stopWait
	if err := cmd.Start(); err != nil {
		return err
	}
	healthCtx, cancelHealth := context.WithCancel(ctx)
	healthDone := make(chan struct{})
	go func() {
		defer close(healthDone)
		s.readHealth(healthCtx, socket)
	}()
	err := cmd.Wait()
	cancelHealth()
	<-healthDone
	output.flush()
	return err
}

func (s *Server) readHealth(ctx context.Context, socket string) {
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socket)
		},
	}
	defer transport.CloseIdleConnections()
	client := &http.Client{Timeout: healthTimeout, Transport: transport}
	if s.checkHealth(ctx, client) {
		return
	}
	ticker := time.NewTicker(healthPollInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if s.checkHealth(ctx, client) {
				return
			}
		}
	}
}

func (s *Server) checkHealth(ctx context.Context, client *http.Client) bool {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://bun/internal/health", nil)
	if err != nil {
		return false
	}
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return false
	}
	var body struct {
		Data struct {
			Ok      bool   `json:"ok"`
			Release string `json:"release"`
		} `json:"data"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil || !body.Data.Ok {
		return false
	}
	rel := body.Data.Release
	s.release.Store(&rel)
	if s.expectedRelease != "" && rel != s.expectedRelease {
		log.Printf("mobius-bun has release %q, and mobius has release %q", rel, s.expectedRelease)
	}
	return true
}

// lineLog writes each line that it gets to the log with the prefix "bun: ".
type lineLog struct{ pending []byte }

func (l *lineLog) Write(p []byte) (int, error) {
	l.pending = append(l.pending, p...)
	for {
		line, rest, found := bytes.Cut(l.pending, []byte("\n"))
		if !found {
			return len(p), nil
		}
		log.Printf("bun: %s", line)
		l.pending = rest
	}
}

func (l *lineLog) flush() {
	if len(l.pending) > 0 {
		log.Printf("bun: %s", l.pending)
	}
}
