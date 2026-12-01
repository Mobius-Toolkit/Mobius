// Package bun runs the Bun server program next to the Mobius server.
package bun

import (
	"bytes"
	"context"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"syscall"
	"time"
)

// Program is the file name of the Bun server program. It is in the directory of the Mobius program.
const Program = "mobius-bun"

const (
	restartDelay = time.Second
	// stopWait is the time between the SIGTERM and the SIGKILL to the program.
	stopWait = 10 * time.Second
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
	cancel context.CancelFunc
	done   chan struct{}
}

// Start starts the program at path with the database db, the socket socket, the GitHub API URL githubAPIURL, the PATH
// agentPath of the agent environment and the poll interval of the engine. extraEnv holds more environment entries
// "NAME=value" for the program. It starts the program again after each exit, until Stop. The program gets the poll
// interval in whole seconds.
func Start(path, db, socket, githubAPIURL, agentPath string, pollInterval time.Duration, extraEnv ...string) (*Server, error) {
	if _, err := os.Stat(path); err != nil {
		return nil, fmt.Errorf("the Bun server program: %w", err)
	}
	env := append(os.Environ(),
		"MOBIUS_DB="+db,
		"MOBIUS_SOCKET="+socket,
		"MOBIUS_GITHUB_API_URL="+githubAPIURL,
		"MOBIUS_AGENT_PATH="+agentPath,
		"MOBIUS_POLL_SECONDS="+strconv.FormatInt(int64(pollInterval/time.Second), 10),
	)
	env = append(env, extraEnv...)
	ctx, cancel := context.WithCancel(context.Background())
	s := &Server{cancel: cancel, done: make(chan struct{})}
	go func() {
		defer close(s.done)
		restart(ctx, path, socket, env)
	}()
	return s, nil
}

// Stop sends SIGTERM to the program, and SIGKILL when it runs 10 seconds later. It waits until the program has ended.
func (s *Server) Stop() {
	s.cancel()
	<-s.done
}

// restart runs the program until ctx ends, and starts it again one second after each exit.
func restart(ctx context.Context, path, socket string, env []string) {
	for {
		err := run(ctx, path, socket, env)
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

func run(ctx context.Context, path, socket string, env []string) error {
	if err := os.Remove(socket); err != nil && !os.IsNotExist(err) {
		return err
	}
	cmd := exec.CommandContext(ctx, path)
	cmd.Env = env
	output := &lineLog{}
	cmd.Stdout, cmd.Stderr = output, output
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	cmd.WaitDelay = stopWait
	err := cmd.Run()
	output.flush()
	return err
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
