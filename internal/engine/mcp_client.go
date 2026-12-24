package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

const (
	bunCloseTimeout = 10 * time.Second
	maxBunErrorBody = 1 << 20
)

// GoTool is a Mobius tool that Go executes through go.sock.
type GoTool struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
}

// GoToolResult is the result of a Mobius tool call through go.sock.
type GoToolResult struct {
	Content string `json:"content"`
	IsError bool   `json:"isError"`
}

// toolDef is a Mobius tool that Go executes.
type toolDef struct {
	Name        string
	Description string
	// Properties gives the JSON schema of each argument. Each argument is required, except the arguments in Optional.
	Properties map[string]any
	// Optional names the arguments that a call can omit.
	Optional []string
	// Run gives the text of the result, or the error that goes back to the agent. The arguments are a JSON object.
	Run func(ctx context.Context, arguments json.RawMessage) (string, error)
}

func mcpURL(addr, key string) string {
	return "http://" + addr + "/mcp/" + key
}

func ghTokenURL(addr, key string) string {
	return "http://" + addr + "/gh-token/" + key
}

func portURL(addr, key string) string {
	return "http://" + addr + "/ports/" + key
}

func (e *Engine) addLiveAgent(a *Agent) {
	e.liveAgentsMu.Lock()
	defer e.liveAgentsMu.Unlock()
	e.liveAgents[a.id] = a
}

func (e *Engine) removeLiveAgent(id int64) {
	e.liveAgentsMu.Lock()
	defer e.liveAgentsMu.Unlock()
	delete(e.liveAgents, id)
}

func (e *Engine) liveAgent(id int64) *Agent {
	e.liveAgentsMu.Lock()
	defer e.liveAgentsMu.Unlock()
	return e.liveAgents[id]
}

func (a *Agent) callerFor(role string) caller {
	if role == "" {
		role = a.spec.Role
	}
	return caller{
		session:      a.id,
		issue:        a.spec.Issue.Int64,
		role:         role,
		organization: a.spec.Organization,
		repository:   a.spec.Repository,
		workstream:   a.spec.Workstream,
		agent:        a,
	}
}

// PublishTranscriptRow sends a Transcript row added by the Bun server program to the live event listeners. folded tells
// that the row is the first prompt of its session.
func (e *Engine) PublishTranscriptRow(row store.Transcript, folded bool) error {
	return e.publishRow(row, folded)
}

// GoToolsList gives the Go role tools of the live session for the Bun MCP host.
func (e *Engine) GoToolsList(_ context.Context, session, role string) ([]GoTool, error) {
	id, err := strconv.ParseInt(session, 10, 64)
	if err != nil {
		return nil, refuse("Invalid session %q.", session)
	}
	a := e.liveAgent(id)
	if a == nil {
		return nil, refuse("The session %s is not open.", session)
	}
	c := a.callerFor(role)
	tools := e.tools(c)
	list := make([]GoTool, 0, len(tools))
	for _, t := range tools {
		props := t.Properties
		if props == nil {
			props = map[string]any{}
		}
		required := append([]string{}, slices.DeleteFunc(slices.Sorted(maps.Keys(props)), func(name string) bool {
			return slices.Contains(t.Optional, name)
		})...)
		list = append(list, GoTool{
			Name:        t.Name,
			Description: t.Description,
			InputSchema: map[string]any{
				"type":                 "object",
				"properties":           props,
				"required":             required,
				"additionalProperties": false,
			},
		})
	}
	return list, nil
}

// GoToolCall executes a Go role tool for the Bun MCP host without recording the Transcript row (Bun records it).
func (e *Engine) GoToolCall(ctx context.Context, session, role, name string, arguments json.RawMessage) (GoToolResult, error) {
	id, err := strconv.ParseInt(session, 10, 64)
	if err != nil {
		return GoToolResult{}, refuse("Invalid session %q.", session)
	}
	a := e.liveAgent(id)
	if a == nil {
		return GoToolResult{}, refuse("The session %s is not open.", session)
	}
	c := a.callerFor(role)
	for _, t := range e.tools(c) {
		if t.Name != name {
			continue
		}
		if len(arguments) == 0 || string(arguments) == "null" {
			arguments = json.RawMessage("{}")
		}
		text, runErr := t.Run(ctx, arguments)
		if runErr != nil {
			return GoToolResult{Content: runErr.Error(), IsError: true}, nil
		}
		return GoToolResult{Content: text, IsError: false}, nil
	}
	return GoToolResult{Content: fmt.Sprintf("Unknown tool %q.", name), IsError: true}, nil
}

// GoGHToken gives the GitHub installation token of the live session for the Bun MCP host.
func (e *Engine) GoGHToken(ctx context.Context, session string) (string, error) {
	id, err := strconv.ParseInt(session, 10, 64)
	if err != nil {
		return "", refuse("Invalid session %q.", session)
	}
	a := e.liveAgent(id)
	if a == nil {
		return "", refuse("The session %s is not open.", session)
	}
	return e.sessionGHToken(ctx, a.spec)
}

// SetSessionBackground records the background task state of the live session from background_state in Bun.
func (e *Engine) SetSessionBackground(session string, running bool) error {
	id, err := strconv.ParseInt(session, 10, 64)
	if err != nil {
		return refuse("Invalid session %q.", session)
	}
	a := e.liveAgent(id)
	if a == nil {
		return refuse("The session %s is not open.", session)
	}
	a.touch()
	a.setBackground(running)
	return nil
}

// AddReplyMessage adds text to the chat key as a message of author, and gives its id.
func (e *Engine) AddReplyMessage(ctx context.Context, key ChatKey, author, text string) (int64, error) {
	message, err := e.addChatMessage(ctx, key, author, text, "", "", nil, nil, false, 0)
	return message.ID, err
}

// AppendReplyMessage adds text to the end of the chat message id and sends the message to the listeners.
func (e *Engine) AppendReplyMessage(ctx context.Context, id int64, text string) error {
	message, err := e.queries.AppendChatMessage(ctx, store.AppendChatMessageParams{Text: text, ID: id})
	if err != nil {
		return err
	}
	e.publish(Change{Message: &message})
	return nil
}

// DeliverSession gives the message of the turn of the live session its delivery time.
func (e *Engine) DeliverSession(ctx context.Context, session string) error {
	id, err := strconv.ParseInt(session, 10, 64)
	if err != nil {
		return refuse("Invalid session %q.", session)
	}
	a := e.liveAgent(id)
	if a == nil {
		return refuse("The session %s is not open.", session)
	}
	return a.deliver(ctx)
}

func (e *Engine) sessionGHToken(ctx context.Context, spec Spec) (string, error) {
	if spec.Role == CoordinatorRole {
		repository, err := e.workstreamRepository(ctx, spec.Organization)
		if err != nil {
			return "", err
		}
		return repository.ReadToken(ctx)
	}
	repository, err := e.repository(spec.Repository)
	if err != nil {
		return "", err
	}
	if spec.Role == LeadRole {
		return repository.Token(ctx)
	}
	return repository.ReadToken(ctx)
}

func (e *Engine) bunCall(ctx context.Context, method, path string, request, answer any) error {
	socket := e.bunSocket.Load()
	if socket == nil {
		return fmt.Errorf("the Bun server program has no socket")
	}
	var body io.Reader
	if request != nil {
		text, err := json.Marshal(request)
		if err != nil {
			return err
		}
		body = bytes.NewReader(text)
	}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", *socket)
		},
	}
	defer transport.CloseIdleConnections()
	httpRequest, err := http.NewRequestWithContext(ctx, method, "http://bun"+path, body)
	if err != nil {
		return err
	}
	if request != nil {
		httpRequest.Header.Set("Content-Type", "application/json")
	}
	response, err := (&http.Client{Transport: transport}).Do(httpRequest)
	if err != nil {
		return fmt.Errorf("call the Bun server program: %w", err)
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		var failure struct {
			Error string `json:"error"`
		}
		if err := json.NewDecoder(io.LimitReader(response.Body, maxBunErrorBody)).Decode(&failure); err == nil && failure.Error != "" {
			return fmt.Errorf("%s", failure.Error)
		}
		return fmt.Errorf("the Bun server program answered with status %d", response.StatusCode)
	}
	if answer == nil {
		return nil
	}
	return json.NewDecoder(response.Body).Decode(answer)
}

func (e *Engine) openPorts(ctx context.Context) (string, error) {
	var answer struct {
		Key string `json:"key"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/ports", map[string]any{}, &answer); err != nil {
		return "", err
	}
	return answer.Key, nil
}

func (e *Engine) closePorts(key string) {
	if key == "" {
		return
	}
	closeCtx, cancel := context.WithTimeout(context.Background(), bunCloseTimeout)
	defer cancel()
	_ = e.bunCall(closeCtx, http.MethodDelete, "/internal/ports/"+url.PathEscape(key), nil, nil)
}

func (e *Engine) openMCPKey(ctx context.Context, session int64, role string, hasGHToken bool) (string, error) {
	var answer struct {
		Key string `json:"key"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/mcp/keys", map[string]any{
		"session":    strconv.FormatInt(session, 10),
		"role":       role,
		"hasGhToken": hasGHToken,
	}, &answer); err != nil {
		return "", err
	}
	return answer.Key, nil
}

func (e *Engine) setMCPCaller(ctx context.Context, key string, session int64, role string, hasGHToken bool) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/mcp/keys/"+url.PathEscape(key)+"/caller", map[string]any{
		"session":    strconv.FormatInt(session, 10),
		"role":       role,
		"hasGhToken": hasGHToken,
	}, nil)
}

func (e *Engine) waitMCPListed(ctx context.Context, key string) bool {
	var answer struct {
		Version string `json:"version"`
	}
	return e.bunCall(ctx, http.MethodGet, "/internal/mcp/keys/"+url.PathEscape(key)+"/listed", nil, &answer) == nil
}

func (e *Engine) closeMCPKey(key string) {
	if key == "" {
		return
	}
	closeCtx, cancel := context.WithTimeout(context.Background(), bunCloseTimeout)
	defer cancel()
	_ = e.bunCall(closeCtx, http.MethodDelete, "/internal/mcp/keys/"+url.PathEscape(key), nil, nil)
}
