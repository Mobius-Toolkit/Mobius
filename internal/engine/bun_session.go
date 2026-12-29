package engine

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

	"github.com/Mobius-Toolkit/Mobius/internal/runner"
)

// sessionEnvPair is a header or an environment variable of an MCP server. Its value is a secret.
type sessionEnvPair struct {
	Name  string
	Value string
}

// sessionMCPServer is an MCP server that a session gets after the Mobius MCP server. A server with a Command is a stdio server
// with Args and Env. Any other server is an http server with URL and Headers.
type sessionMCPServer struct {
	Name    string
	URL     string
	Headers []sessionEnvPair
	Command string
	Args    []string
	Env     []sessionEnvPair
}

// sessionTurn is one Prompt of a session for the Bun server program. FollowsRole tells that the session got its binding
// from its Role. Dir and Subject are the fields of the usage row of the turn. The limits and the texts are the settings
// of the loop of the retries, the pauses and the autonomous turns.
type sessionTurn struct {
	Text        string
	Images      []Image
	FollowsRole bool
	Dir         string
	Subject     map[string]any
	HangTimeout time.Duration
	// BackgroundTimeout is the time after which a check and an open tool call wait no more.
	BackgroundTimeout time.Duration
	AbsorbTimeout     time.Duration
	MaxRetries        int
	// RetryText is the retry prompt of the Role. It is also the prompt of a check.
	RetryText string
	// Wait makes the Bun server program send the prompt again while a background task runs.
	Wait *backgroundWait
}

// backgroundWait is the wait for the background tasks of a session. Interval is the time between two prompts, Timeout the
// total time of the wait, and Note the Transcript note that ends the wait after Timeout.
type backgroundWait struct {
	Interval time.Duration
	Timeout  time.Duration
	Note     string
}

// turnOutcome is how a Prompt ended: outcomeDone, outcomeMoved or outcomeHung.
type turnOutcome string

// The outcomes of a Prompt: the turn ended, the Role of the session moved to another Harness while it waited for a pause,
// or the agent had no activity after the last retry.
const (
	outcomeDone  turnOutcome = "done"
	outcomeMoved turnOutcome = "moved"
	outcomeHung  turnOutcome = "hung"
)

// turnResult is the answer of a Prompt.
type turnResult struct {
	Outcome turnOutcome
}

// sessionError is the error of a request that the Bun server program refused. It wraps the error of the agent when the
// agent gave one.
type sessionError struct {
	text string
	acp  *acp.RequestError
	// updates is the number of events that the agent wrote before its error answer to a prompt or a configure request.
	updates int
}

func (e *sessionError) Error() string {
	return e.text
}

func (e *sessionError) Unwrap() error {
	if e.acp == nil {
		return nil
	}
	return e.acp
}

// bunSession is one ACP session of a Harness. The Bun server program runs the Harness process and the ACP connection. The
// session calls the routes of the program on its Unix socket.
type bunSession struct {
	client   *http.Client
	id       string
	images   bool
	steering bool
	stop     context.CancelFunc
	finished chan struct{}

	mu sync.Mutex
	// updates receives each session/update event.
	updates func(json.RawMessage, bool)
	// received is the number of update events and auth events that the session has handled. changed closes at each change of received
	// and ended.
	received int
	ended    bool
	changed  chan struct{}
}

// sessionPair is a header or an environment variable in the JSON of a session route.
type sessionPair struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// sessionServer is an MCP server in the JSON of a session route.
type sessionServer struct {
	Name    string        `json:"name"`
	URL     string        `json:"url"`
	Headers []sessionPair `json:"headers"`
	Command string        `json:"command"`
	Args    []string      `json:"args"`
	Env     []sessionPair `json:"env"`
}

func sessionPairs(pairs []sessionEnvPair) []sessionPair {
	converted := make([]sessionPair, 0, len(pairs))
	for _, pair := range pairs {
		converted = append(converted, sessionPair(pair))
	}
	return converted
}

// sessionServers gives servers in the JSON of a session route.
func sessionServers(servers []sessionMCPServer) []sessionServer {
	converted := make([]sessionServer, 0, len(servers))
	for _, server := range servers {
		args := server.Args
		if args == nil {
			args = []string{}
		}
		converted = append(converted, sessionServer{Name: server.Name, URL: server.URL, Headers: sessionPairs(server.Headers), Command: server.Command, Args: args, Env: sessionPairs(server.Env)})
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

// attachSession reads the updates of the session id that the Bun server program started on socket. images and steering tell what
// the agent supports.
// It gives the params of each session/update notification to updates, as the agent sent them. The second argument is
// true when the agent wrote the notification after the response to the last prompt.
func attachSession(socket, id string, images, steering bool, updates func(json.RawMessage, bool)) (*bunSession, error) {
	session := &bunSession{client: unixClient(socket), id: id, images: images, steering: steering, updates: updates, changed: make(chan struct{}), finished: make(chan struct{})}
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

// WaitForUpdates holds until the session has handled count update events, or the session ended. The Bun server program
// gives count in its answer to the open of the session.
func (s *bunSession) WaitForUpdates(ctx context.Context, count int) error {
	return s.waitForUpdates(ctx, count)
}

// call sends one request to the route path of the Bun server program, and decodes the answer into answer when it is not
// nil.
func (s *bunSession) call(ctx context.Context, method, path string, request, answer any) error {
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
		return sessionRefusal(response)
	}
	if answer == nil {
		return nil
	}
	return json.NewDecoder(response.Body).Decode(answer)
}

func sessionRefusal(response *http.Response) error {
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
	refused := &sessionError{text: failure.Error, updates: failure.Updates}
	if failure.ACP != nil {
		refused.acp = &acp.RequestError{Code: failure.ACP.Code, Message: failure.ACP.Message, Data: failure.ACP.Data}
	}
	return refused
}

func (s *bunSession) path(suffix string) string {
	return "/internal/sessions/" + url.PathEscape(s.id) + suffix
}

func (s *bunSession) open(ctx context.Context) (io.ReadCloser, error) {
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
		return nil, sessionRefusal(response)
	}
	return response.Body, nil
}

// read gives each event of the updates route to the session, in order, until the route ends. The end of the route is
// also the end of the session.
func (s *bunSession) read(body io.ReadCloser) {
	defer close(s.finished)
	defer func() { _ = body.Close() }()
	lines := bufio.NewScanner(body)
	lines.Buffer(nil, 1<<28)
	for lines.Scan() {
		var event struct {
			Type   string          `json:"type"`
			Params json.RawMessage `json:"params"`
			Late   bool            `json:"late"`
			Kind   string          `json:"kind"`
			Label  string          `json:"label"`
			Detail string          `json:"detail"`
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
				updates(event.Params, event.Late)
			}
			s.mu.Lock()
			s.received++
			s.notify()
			s.mu.Unlock()
		case "auth":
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

func (s *bunSession) markEnded() {
	s.mu.Lock()
	s.ended = true
	s.notify()
	s.mu.Unlock()
}

// notify wakes each waiter. The caller holds mu.
func (s *bunSession) notify() {
	close(s.changed)
	s.changed = make(chan struct{})
}

// ID gives the ACP session id.
func (s *bunSession) ID() string {
	return s.id
}

// ImagesSupported tells if the agent declared that it reads the images of a prompt.
func (s *bunSession) ImagesSupported() bool {
	return s.images
}

// Steering tells if the agent puts a message into a running turn with Steer.
func (s *bunSession) Steering() bool {
	return s.steering
}

// Prompt asks the Bun server program to run the loop of one prompt: it sends the text and then each image, and holds
// until the turn ends. The loop does the retries, the wait for a pause and the wait for an autonomous turn. The updates
// of the turn go to the updates function of Start before Prompt returns.
func (s *bunSession) Prompt(ctx context.Context, turn sessionTurn) (turnResult, error) {
	images := make([]map[string]string, 0, len(turn.Images))
	for _, image := range turn.Images {
		images = append(images, map[string]string{"mimeType": image.MIMEType, "data": base64.StdEncoding.EncodeToString(image.Data)})
	}
	var answer struct {
		Outcome turnOutcome `json:"outcome"`
		Updates int         `json:"updates"`
	}
	request := map[string]any{
		"text": turn.Text, "images": images, "followsRole": turn.FollowsRole,
		"dir": turn.Dir, "subject": turn.Subject,
		"limits": map[string]any{
			"hangTimeout": turn.HangTimeout.Milliseconds(), "backgroundTimeout": turn.BackgroundTimeout.Milliseconds(),
			"absorbTimeout": turn.AbsorbTimeout.Milliseconds(), "startTimeout": runner.StartTimeout.Milliseconds(),
			"maxRetries": turn.MaxRetries,
		},
		"texts": map[string]any{
			"retry": turn.RetryText, "hangFor": turn.HangTimeout.String(), "backgroundFor": turn.BackgroundTimeout.String(),
			"absorbFor": turn.AbsorbTimeout.String(),
		},
	}
	route := "/prompt"
	var body any = request
	if turn.Wait != nil {
		route = "/wait-background"
		body = map[string]any{
			"turn": request, "interval": turn.Wait.Interval.Milliseconds(), "timeout": turn.Wait.Timeout.Milliseconds(),
			"note": turn.Wait.Note,
		}
	}
	if err := s.call(ctx, http.MethodPost, s.path(route), body, &answer); err != nil {
		var refused *sessionError
		if !errors.As(err, &refused) {
			return turnResult{}, err
		}
		if waitErr := s.waitForUpdates(ctx, refused.updates); waitErr != nil {
			return turnResult{}, waitErr
		}
		return turnResult{}, err
	}
	if err := s.waitForUpdates(ctx, answer.Updates); err != nil {
		return turnResult{}, err
	}
	return turnResult{Outcome: answer.Outcome}, nil
}

// waitForUpdates holds until the session has handled count update events, or the session ended.
func (s *bunSession) waitForUpdates(ctx context.Context, count int) error {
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

// Steer puts text into the turn of a prompt that sends its text, and gives true when the agent took it. running is false
// while no turn sends a prompt: the agent then changes nothing. The request has the limit runner.StartTimeout.
func (s *bunSession) Steer(ctx context.Context, text string) (running, injected bool, err error) {
	var answer struct {
		Running  bool `json:"running"`
		Injected bool `json:"injected"`
	}
	err = s.call(ctx, http.MethodPost, s.path("/steer"), map[string]any{"text": text, "startTimeout": runner.StartTimeout.Milliseconds()}, &answer)
	return answer.Running, answer.Injected, err
}

// Cancel asks the agent to end the turn of the session that runs. With sending, it does nothing while no turn sends a
// prompt.
func (s *bunSession) Cancel(ctx context.Context, sending bool) error {
	return s.call(ctx, http.MethodPost, s.path("/cancel"), map[string]any{"sending": sending}, nil)
}

// Stop asks the Bun server program to stop the turn that runs. While no turn runs, or while a prompt waits for a pause,
// it only marks the stop, so no prompt goes out and no cancel reaches an autonomous turn.
func (s *bunSession) Stop(ctx context.Context) error {
	return s.call(ctx, http.MethodPost, s.path("/stop"), map[string]any{"action": "request"}, nil)
}

// TakeStop clears the mark of a stop.
func (s *bunSession) TakeStop(ctx context.Context) error {
	return s.call(ctx, http.MethodPost, s.path("/stop"), map[string]any{"action": "take"}, nil)
}

// SetDelivery sets the chat message that gets its delivery time at the first work update of the next turn, or 0 for no
// message.
func (s *bunSession) SetDelivery(ctx context.Context, message int64) error {
	return s.call(ctx, http.MethodPost, s.path("/delivery"), map[string]any{"action": "set", "message": message}, nil)
}

// Deliver gives the chat message of SetDelivery its delivery time, unless it has the time already.
func (s *bunSession) Deliver(ctx context.Context) error {
	return s.call(ctx, http.MethodPost, s.path("/delivery"), map[string]any{"action": "deliver", "message": 0}, nil)
}

// CannotDo gives the reason of the cannot_do call to the Bun server program. It also ends the background state.
func (s *bunSession) CannotDo(ctx context.Context, reason string) error {
	return s.call(ctx, http.MethodPost, s.path("/cannot-do"), map[string]any{"action": "set", "reason": reason}, nil)
}

// CannotDoReason gives the reason of the cannot_do call of the last turn, or "".
func (s *bunSession) CannotDoReason(ctx context.Context) (string, error) {
	var answer struct {
		Reason string `json:"reason"`
	}
	err := s.call(ctx, http.MethodPost, s.path("/cannot-do"), map[string]any{"action": "read", "reason": ""}, &answer)
	return answer.Reason, err
}

// Move makes the Transcript rows of the later updates belong to the sessions row row.
func (s *bunSession) Move(ctx context.Context, row int64) error {
	return s.call(ctx, http.MethodPost, s.path("/move"), map[string]any{"session": row}, nil)
}

// SetUpdates makes the session send its session/update notifications to updates.
func (s *bunSession) SetUpdates(updates func(json.RawMessage, bool)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.updates = updates
}

// Alive tells if the Harness process of the session runs.
func (s *bunSession) Alive() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return !s.ended
}

// Close ends the agent process and each process that the agent started.
func (s *bunSession) Close() {
	closeCtx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	// The Bun server program also ends the session when it is not running.
	_ = s.call(closeCtx, http.MethodDelete, s.path(""), nil, nil)
	if s.stop != nil {
		s.stop()
		<-s.finished
	}
}
