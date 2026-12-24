package runner

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"sync"
	"time"

	"github.com/coder/acp-go-sdk"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
)

// Image is an image of a prompt.
type Image struct {
	MIMEType string
	Data     []byte
}

// Pair is a header or an environment variable of an MCP server. Its value is a secret.
type Pair struct {
	Name  string
	Value string
}

// MCPServer is an MCP server that a session gets after the Mobius MCP server. A server with a Command is a stdio server
// with Args and Env. Any other server is an http server with URL and Headers.
type MCPServer struct {
	Name    string
	URL     string
	Headers []Pair
	Command string
	Args    []string
	Env     []Pair
}

// AuthStatus is the account that Claude Code uses. Kind is "account" for the Claude subscription. The other kinds are
// "api_key", "gateway", "external" and "none" (logged out). It has no email: the notification has one, and nothing
// reads it.
type AuthStatus struct {
	Kind   string
	Label  string
	Detail string
}

// PromptResult is the result of session/prompt.
type PromptResult struct {
	StopReason acp.StopReason `json:"stopReason"`
	// Usage is the raw usage field, a draft of ACP, or nil.
	Usage json.RawMessage `json:"usage"`
	// Meta is the raw _meta field, or nil.
	Meta json.RawMessage `json:"_meta"`
	// Hung tells that the watch of the hang sent the cancel and stopped the wait for the response. The other fields are
	// then empty.
	Hung bool
}

// Watch asks the Bun server program to watch the hang of the turn of a prompt. Session is the id of the sessions
// row, and Retries is the number of retry prompts that the session got. The Bun server program sends the cancel after
// HangTimeout with no activity. CheckText is the prompt of a check, CheckNote is its note, and OpenCallNote is the note
// of a wait for an open tool call. A check and an open tool call wait at most BackgroundTimeout.
type Watch struct {
	Session           int64
	Retries           int
	HangTimeout       time.Duration
	BackgroundTimeout time.Duration
	CheckText         string
	CheckNote         string
	OpenCallNote      string
}

// SessionError is the error of a request that the Bun server program refused. It wraps the error of the agent when the
// agent gave one.
type SessionError struct {
	text string
	acp  *acp.RequestError
	// updates is the number of events that the agent wrote before its error answer to a prompt or a configure request.
	updates int
}

func (e *SessionError) Error() string {
	return e.text
}

func (e *SessionError) Unwrap() error {
	if e.acp == nil {
		return nil
	}
	return e.acp
}

// Session is one ACP session of a Harness. The Bun server program runs the Harness process and the ACP connection. The
// session calls the routes of the program on its Unix socket.
type Session struct {
	client   *http.Client
	id       string
	images   bool
	steering bool
	stop     context.CancelFunc
	finished chan struct{}

	mu sync.Mutex
	// updates receives each session/update event. auth receives each account event. Until SetAuth, pending holds the
	// last one.
	updates func(json.RawMessage, bool, string, bool)
	auth    func(AuthStatus)
	pending *AuthStatus
	// received is the number of update events and auth events that the session has handled. changed closes at each change of received
	// and ended.
	received int
	ended    bool
	changed  chan struct{}
}

type sessionPair struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

type sessionServer struct {
	Name    string        `json:"name"`
	URL     string        `json:"url"`
	Headers []sessionPair `json:"headers"`
	Command string        `json:"command"`
	Args    []string      `json:"args"`
	Env     []sessionPair `json:"env"`
}

func sessionPairs(pairs []Pair) []sessionPair {
	converted := make([]sessionPair, 0, len(pairs))
	for _, pair := range pairs {
		converted = append(converted, sessionPair(pair))
	}
	return converted
}

func unixClient(socket string) *http.Client {
	return &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socket)
		},
	}}
}

// Start asks the Bun server program on socket to start the agent of harness in cwd with the Mobius MCP server at
// mcpURL, and then the MCP servers of servers in their order, and to open a session.
// With an empty mcpURL, the session has no Mobius MCP server.
// It gives the params of each session/update notification to updates, as the agent sent them. The second argument is
// true when the agent wrote the notification after the response to the last prompt. The third argument is the text of
// the Transcript row of the message chunk or the thought chunk that the notification joined, or "". The fourth argument
// is true when the turn is limited after the notification.
// The Transcript rows of the notifications belong to the sessions row row.
// With chrome true, the session starts Claude Code with the flag --chrome.
// The gh of the agent gets its token from ghTokenURL. With an empty ghTokenURL, the gh of the agent refuses to run.
// The mobius-port of the agent gets its ports from portURL. With an empty portURL, it refuses to run.
func Start(ctx context.Context, socket string, row int64, harness config.Harness, contextLimit int, shortCache, chrome bool, cwd, dataDir, mcpURL string, servers []MCPServer, ghTokenURL, ghMark, portURL string, updates func(json.RawMessage, bool, string, bool)) (*Session, error) {
	converted := make([]sessionServer, 0, len(servers))
	for _, server := range servers {
		args := server.Args
		if args == nil {
			args = []string{}
		}
		converted = append(converted, sessionServer{Name: server.Name, URL: server.URL, Headers: sessionPairs(server.Headers), Command: server.Command, Args: args, Env: sessionPairs(server.Env)})
	}
	session := &Session{client: unixClient(socket), updates: updates, changed: make(chan struct{}), finished: make(chan struct{})}
	var started struct {
		ID       string `json:"id"`
		Images   bool   `json:"images"`
		Steering bool   `json:"steering"`
	}
	err := session.call(ctx, http.MethodPost, "/internal/sessions", map[string]any{
		"session": row, "harness": harness, "contextLimit": contextLimit, "shortCache": shortCache, "chrome": chrome,
		"cwd": cwd, "dataDir": dataDir, "mcpUrl": mcpURL, "servers": converted,
		"ghTokenUrl": ghTokenURL, "ghMark": ghMark, "portUrl": portURL,
		"startTimeout": StartTimeout.Milliseconds(),
	}, &started)
	if err != nil {
		return nil, err
	}
	session.id, session.images, session.steering = started.ID, started.Images, started.Steering
	streamCtx, stop := context.WithCancel(context.Background())
	body, err := session.open(streamCtx)
	if err != nil {
		stop()
		session.Close()
		return nil, err
	}
	session.stop = stop
	go session.read(body)
	return session, nil
}

// call sends one request to the route path of the Bun server program, and decodes the answer into answer when it is not
// nil.
func (s *Session) call(ctx context.Context, method, path string, request, answer any) error {
	var body io.Reader
	if request != nil {
		text, err := json.Marshal(request)
		if err != nil {
			return err
		}
		body = bytes.NewReader(text)
	}
	httpRequest, err := http.NewRequestWithContext(ctx, method, "http://bun"+path, body)
	if err != nil {
		return err
	}
	httpRequest.Header.Set("Content-Type", "application/json")
	response, err := s.client.Do(httpRequest)
	if err != nil {
		return fmt.Errorf("call the Bun server program: %w", err)
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusOK {
		return refusal(response)
	}
	if answer == nil {
		return nil
	}
	return json.NewDecoder(response.Body).Decode(answer)
}

func refusal(response *http.Response) error {
	var failure struct {
		Error   string `json:"error"`
		Updates int    `json:"updates"`
		ACP     *struct {
			Code    int             `json:"code"`
			Message string          `json:"message"`
			Data    json.RawMessage `json:"data"`
		} `json:"acp"`
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&failure); err != nil || failure.Error == "" {
		return fmt.Errorf("the Bun server program answered with status %d", response.StatusCode)
	}
	refused := &SessionError{text: failure.Error, updates: failure.Updates}
	if failure.ACP != nil {
		refused.acp = &acp.RequestError{Code: failure.ACP.Code, Message: failure.ACP.Message, Data: failure.ACP.Data}
	}
	return refused
}

func (s *Session) path(suffix string) string {
	return "/internal/sessions/" + url.PathEscape(s.id) + suffix
}

func (s *Session) open(ctx context.Context) (io.ReadCloser, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://bun"+s.path("/updates"), nil)
	if err != nil {
		return nil, err
	}
	response, err := s.client.Do(request)
	if err != nil {
		return nil, fmt.Errorf("read the updates of the session: %w", err)
	}
	if response.StatusCode != http.StatusOK {
		defer func() { _ = response.Body.Close() }()
		return nil, refusal(response)
	}
	return response.Body, nil
}

// read gives each event of the updates route to the session, in order, until the route ends. The end of the route is
// also the end of the session.
func (s *Session) read(body io.ReadCloser) {
	defer close(s.finished)
	defer func() { _ = body.Close() }()
	lines := bufio.NewScanner(body)
	lines.Buffer(nil, 1<<28)
	for lines.Scan() {
		var event struct {
			Type    string          `json:"type"`
			Params  json.RawMessage `json:"params"`
			Late    bool            `json:"late"`
			Chunk   string          `json:"chunk"`
			Limited bool            `json:"limited"`
			Kind    string          `json:"kind"`
			Label   string          `json:"label"`
			Detail  string          `json:"detail"`
		}
		if err := json.Unmarshal(lines.Bytes(), &event); err != nil {
			continue
		}
		switch event.Type {
		case "update":
			s.mu.Lock()
			updates := s.updates
			s.mu.Unlock()
			if updates != nil {
				updates(event.Params, event.Late, event.Chunk, event.Limited)
			}
			s.mu.Lock()
			s.received++
			s.notify()
			s.mu.Unlock()
		case "auth":
			s.receiveAuth(AuthStatus{Kind: event.Kind, Label: event.Label, Detail: event.Detail})
			s.mu.Lock()
			s.received++
			s.notify()
			s.mu.Unlock()
		case "end":
			s.markEnded()
			return
		}
	}
	s.markEnded()
}

func (s *Session) markEnded() {
	s.mu.Lock()
	s.ended = true
	s.notify()
	s.mu.Unlock()
}

// notify wakes each waiter. The caller holds mu.
func (s *Session) notify() {
	close(s.changed)
	s.changed = make(chan struct{})
}

// ID gives the ACP session id.
func (s *Session) ID() string {
	return s.id
}

// ImagesSupported tells if the agent declared that it reads the images of a prompt.
func (s *Session) ImagesSupported() bool {
	return s.images
}

// Steering tells if the agent puts a message into a running turn with Steer.
func (s *Session) Steering() bool {
	return s.steering
}

// Configure sets the model, the effort when it is not empty, and the full auto mode. The updates that the agent wrote
// before Configure answered go to the updates function of Start before Configure returns.
func (s *Session) Configure(ctx context.Context, model, effort string) error {
	var answer struct {
		Updates int `json:"updates"`
	}
	if err := s.call(ctx, http.MethodPost, s.path("/configure"), map[string]any{"model": model, "effort": effort, "startTimeout": StartTimeout.Milliseconds()}, &answer); err != nil {
		var refused *SessionError
		if errors.As(err, &refused) {
			if waitErr := s.waitForUpdates(ctx, refused.updates); waitErr != nil {
				return waitErr
			}
		}
		return err
	}
	return s.waitForUpdates(ctx, answer.Updates)
}

// Prompt sends text and then each image, and holds until the turn ends. The updates of the turn go to the updates
// function of Start before Prompt returns. A prompt with no text has no text block. An error of the agent is an
// *acp.RequestError.
func (s *Session) Prompt(ctx context.Context, text string, images []Image) (PromptResult, error) {
	return s.prompt(ctx, text, images, nil)
}

// PromptWatched is Prompt with the watch of the hang of its turn.
func (s *Session) PromptWatched(ctx context.Context, text string, images []Image, watch Watch) (PromptResult, error) {
	return s.prompt(ctx, text, images, &watch)
}

func (s *Session) prompt(ctx context.Context, text string, images []Image, watch *Watch) (PromptResult, error) {
	sent := make([]map[string]string, 0, len(images))
	for _, image := range images {
		sent = append(sent, map[string]string{"mimeType": image.MIMEType, "data": base64.StdEncoding.EncodeToString(image.Data)})
	}
	var answer struct {
		Hung       bool            `json:"hung"`
		StopReason string          `json:"stopReason"`
		Usage      json.RawMessage `json:"usage"`
		Meta       json.RawMessage `json:"meta"`
		Updates    int             `json:"updates"`
	}
	request := map[string]any{"text": text, "images": sent}
	if watch != nil {
		request["watch"] = map[string]any{
			"session": watch.Session, "retries": watch.Retries,
			"hangTimeout": watch.HangTimeout.Milliseconds(), "backgroundTimeout": watch.BackgroundTimeout.Milliseconds(),
			"startTimeout": StartTimeout.Milliseconds(),
			"checkText":    watch.CheckText, "checkNote": watch.CheckNote, "openCallNote": watch.OpenCallNote,
		}
	}
	if err := s.call(ctx, http.MethodPost, s.path("/prompt"), request, &answer); err != nil {
		var refused *SessionError
		if !errors.As(err, &refused) {
			return PromptResult{}, err
		}
		if waitErr := s.waitForUpdates(ctx, refused.updates); waitErr != nil {
			return PromptResult{}, waitErr
		}
		if refused.acp != nil {
			return PromptResult{}, refused.acp
		}
		return PromptResult{}, err
	}
	if err := s.waitForUpdates(ctx, answer.Updates); err != nil {
		return PromptResult{}, err
	}
	return PromptResult{StopReason: acp.StopReason(answer.StopReason), Usage: answer.Usage, Meta: answer.Meta, Hung: answer.Hung}, nil
}

// waitForUpdates holds until the session has handled count update events, or the session ended.
func (s *Session) waitForUpdates(ctx context.Context, count int) error {
	for {
		s.mu.Lock()
		done := s.received >= count || s.ended
		changed := s.changed
		s.mu.Unlock()
		if done {
			return nil
		}
		select {
		case <-changed:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

// Steer puts text into the turn of the session that runs, and gives true when the agent took it. With no running turn,
// the agent changes nothing and Steer gives false. The request has the limit StartTimeout.
func (s *Session) Steer(ctx context.Context, text string) (bool, error) {
	var answer struct {
		Injected bool `json:"injected"`
	}
	err := s.call(ctx, http.MethodPost, s.path("/steer"), map[string]any{"text": text, "startTimeout": StartTimeout.Milliseconds()}, &answer)
	return answer.Injected, err
}

// Cancel asks the agent to end the turn of the session that runs.
func (s *Session) Cancel(ctx context.Context) error {
	return s.call(ctx, http.MethodPost, s.path("/cancel"), nil, nil)
}

// Move makes the Transcript rows of the later updates belong to the sessions row row.
func (s *Session) Move(ctx context.Context, row int64) error {
	return s.call(ctx, http.MethodPost, s.path("/move"), map[string]any{"session": row}, nil)
}

// SetUpdates makes the session send its session/update notifications to updates.
func (s *Session) SetUpdates(updates func(json.RawMessage, bool, string, bool)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.updates = updates
}

// SetAuth makes the session send its account notifications to auth. The agent sends the first notification at its
// start, before Start returns, so SetAuth also sends the last notification that came before it.
func (s *Session) SetAuth(auth func(AuthStatus)) {
	s.mu.Lock()
	s.auth = auth
	pending := s.pending
	s.pending = nil
	s.mu.Unlock()
	if pending != nil {
		auth(*pending)
	}
}

func (s *Session) receiveAuth(status AuthStatus) {
	s.mu.Lock()
	auth := s.auth
	if auth == nil {
		s.pending = &status
	}
	s.mu.Unlock()
	if auth != nil {
		auth(status)
	}
}

// Alive tells if the Harness process of the session runs.
func (s *Session) Alive() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return !s.ended
}

// Close ends the agent process and each process that the agent started.
func (s *Session) Close() {
	closeCtx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	// The Bun server program also ends the session when it is not running.
	_ = s.call(closeCtx, http.MethodDelete, s.path(""), nil, nil)
	if s.stop != nil {
		s.stop()
		<-s.finished
	}
}
