package fakeagent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/acp-go-sdk"
	sdk "github.com/modelcontextprotocol/go-sdk/mcp"
)

type client struct {
	dir  string
	conn *acp.Connection

	mu      sync.Mutex
	updates []map[string]any
}

// start serves script to a new client in the test process.
func start(t *testing.T, script string) *client {
	t.Helper()
	c := &client{dir: t.TempDir()}
	path := filepath.Join(c.dir, "claude-agent-acp.toml")
	if err := os.WriteFile(path, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	agentIn, clientOut := io.Pipe()
	clientIn, agentOut := io.Pipe()
	go func() { _ = Serve(path, agentIn, agentOut) }()
	c.conn = acp.NewConnection(c.handle, clientOut, clientIn)
	t.Cleanup(func() { _ = clientOut.Close() })
	return c
}

func (c *client) handle(_ context.Context, method string, params json.RawMessage) (any, *acp.RequestError) {
	if method != acp.ClientMethodSessionUpdate {
		return nil, acp.NewMethodNotFound(method)
	}
	var notification struct {
		Update map[string]any `json:"update"`
	}
	if err := json.Unmarshal(params, &notification); err != nil {
		return nil, acp.NewInvalidParams(err.Error())
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.updates = append(c.updates, notification.Update)
	return nil, nil
}

// takeUpdates gives the updates since the last call.
func (c *client) takeUpdates() []map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	updates := c.updates
	c.updates = nil
	return updates
}

func (c *client) call(t *testing.T, method string, params, result any) error {
	t.Helper()
	raw, err := acp.SendRequest[json.RawMessage](c.conn, context.Background(), method, params)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(raw, result); err != nil {
		t.Fatal(err)
	}
	return nil
}

func (c *client) newSession(t *testing.T, mcpURL string) error {
	t.Helper()
	var response map[string]any
	return c.call(t, acp.AgentMethodSessionNew, map[string]any{
		"cwd":        c.dir,
		"mcpServers": []any{map[string]any{"type": "http", "name": "mobius", "url": mcpURL, "headers": []any{}}},
	}, &response)
}

func (c *client) send(text string) (string, error) {
	response, err := acp.SendRequest[acp.PromptResponse](c.conn, context.Background(), acp.AgentMethodSessionPrompt, map[string]any{
		"sessionId": "fake-session",
		"prompt":    []any{map[string]any{"type": "text", "text": text}},
	})
	return string(response.StopReason), err
}

// prompt gives the text of the agent message chunks of the turn and the stop reason.
func (c *client) prompt(t *testing.T, text string) (string, string) {
	t.Helper()
	stopReason, err := c.send(text)
	if err != nil {
		t.Fatal(err)
	}
	return messages(c.takeUpdates()), stopReason
}

func messages(updates []map[string]any) string {
	var texts []string
	for _, update := range updates {
		if update["sessionUpdate"] == "agent_message_chunk" {
			texts = append(texts, update["content"].(map[string]any)["text"].(string))
		}
	}
	return strings.Join(texts, "|")
}

func TestTheOptionsComeInIDOrderAndASetChangesTheCurrentValue(t *testing.T) {
	c := start(t, `
[options]
model = ["sonnet", "opus"]
mode = ["default", "bypassPermissions"]
`)
	var session struct {
		SessionID     string           `json:"sessionId"`
		ConfigOptions []map[string]any `json:"configOptions"`
	}
	if err := c.call(t, acp.AgentMethodSessionNew, map[string]any{"cwd": c.dir, "mcpServers": []any{}}, &session); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(session.SessionID, "fake-session-") || len(session.ConfigOptions) != 2 ||
		session.ConfigOptions[0]["id"] != "mode" || session.ConfigOptions[0]["category"] != "mode" ||
		session.ConfigOptions[1]["id"] != "model" || session.ConfigOptions[1]["currentValue"] != "sonnet" {
		t.Fatalf("session = %+v", session)
	}

	var set struct {
		ConfigOptions []map[string]any `json:"configOptions"`
	}
	if err := c.call(t, acp.AgentMethodSessionSetConfigOption, map[string]any{"sessionId": "fake-session", "configId": "model", "value": "opus"}, &set); err != nil {
		t.Fatal(err)
	}

	if set.ConfigOptions[1]["currentValue"] != "opus" {
		t.Errorf("options = %+v", set.ConfigOptions)
	}
	updates := c.takeUpdates()
	if len(updates) != 1 || updates[0]["sessionUpdate"] != "config_option_update" {
		t.Errorf("updates = %+v", updates)
	}
	err := c.call(t, acp.AgentMethodSessionSetConfigOption, map[string]any{"sessionId": "fake-session", "configId": "effort", "value": "low"}, &set)
	var refused *acp.RequestError
	if !errors.As(err, &refused) || refused.Code != -32602 {
		t.Errorf("error = %v", err)
	}
}

func TestABusyPromptSendsToolCallUpdatesBeforeItsReply(t *testing.T) {
	c := start(t, `
[[prompts]]
busy = "100ms"
reply = ["done"]
`)
	if err := c.newSession(t, ""); err != nil {
		t.Fatal(err)
	}

	if _, err := c.send("go"); err != nil {
		t.Fatal(err)
	}

	updates := c.takeUpdates()
	if len(updates) < 3 || updates[0]["sessionUpdate"] != "tool_call_update" || updates[len(updates)-1]["sessionUpdate"] != "agent_message_chunk" {
		t.Errorf("updates = %+v", updates)
	}
}

func TestUpdatesAfterReplyComeAfterTheReplyAndBeforeTheResponse(t *testing.T) {
	c := start(t, `
[[prompts]]
reply = ["done"]
updates_after_reply = ['{"sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "failed"}']
`)
	if err := c.newSession(t, ""); err != nil {
		t.Fatal(err)
	}

	if _, err := c.send("go"); err != nil {
		t.Fatal(err)
	}

	updates := c.takeUpdates()
	if len(updates) != 2 || updates[0]["sessionUpdate"] != "agent_message_chunk" || updates[1]["sessionUpdate"] != "tool_call_update" {
		t.Errorf("updates = %+v", updates)
	}
}

func TestAPromptWithWhenAnswersByTextAndTheOtherPromptsAnswerInOrder(t *testing.T) {
	c := start(t, `
[[prompts]]
reply = ["first"]

[[prompts]]
when = "plan"
reply = ["a plan", "in two chunks"]

[[prompts]]
reply = ["second"]
`)

	var got []string
	for _, text := range []string{"Hello.", "Make a plan.", "Continue.", "And now?"} {
		reply, stopReason := c.prompt(t, text)
		got = append(got, reply+" "+stopReason)
	}

	want := []string{"first end_turn", "a plan|in two chunks end_turn", "second end_turn", " end_turn"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("replies = %q", got)
	}
}

func TestAPromptResponseHasTheUsageAndTheMetaOfTheScript(t *testing.T) {
	c := start(t, `
[[prompts]]
usage = '{"inputTokens": 10}'
meta = '{"quota": {}}'
`)
	if err := c.newSession(t, ""); err != nil {
		t.Fatal(err)
	}

	var response map[string]any
	err := c.call(t, acp.AgentMethodSessionPrompt, map[string]any{
		"sessionId": "fake-session",
		"prompt":    []any{map[string]any{"type": "text", "text": "go"}},
	}, &response)
	if err != nil {
		t.Fatal(err)
	}

	want := map[string]any{"stopReason": "end_turn", "usage": map[string]any{"inputTokens": 10.0}, "_meta": map[string]any{"quota": map[string]any{}}}
	if !reflect.DeepEqual(response, want) {
		t.Errorf("response = %+v", response)
	}
}

func TestATurnSendsTheUpdatesThenTheReplyThenTheShellOutput(t *testing.T) {
	c := start(t, `
[[prompts]]
updates = ['{"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "Hmm."}}']
reply = ["Done."]
shell = "echo out; echo err >&2; exit 3"
`)

	if _, err := c.send("Run it."); err != nil {
		t.Fatal(err)
	}

	updates := c.takeUpdates()
	if len(updates) != 3 || updates[0]["sessionUpdate"] != "agent_thought_chunk" {
		t.Fatalf("updates = %+v", updates)
	}
	if reply := messages(updates[1:]); reply != "Done.|out\nerr\nexit 3" {
		t.Errorf("reply = %q", reply)
	}
}

type echoInput struct {
	Text   string `json:"text"`
	Fail   bool   `json:"fail,omitempty"`
	Number int64  `json:"number,omitempty"`
}

// mcpServer serves an MCP server with the tool echo, and gives its URL.
func mcpServer(t *testing.T) string {
	t.Helper()
	server := sdk.NewServer(&sdk.Implementation{Name: "test", Version: "0.1.0"}, nil)
	sdk.AddTool(server, &sdk.Tool{Name: "echo"}, func(_ context.Context, _ *sdk.CallToolRequest, input echoInput) (*sdk.CallToolResult, any, error) {
		text := input.Text
		if input.Number != 0 {
			text += fmt.Sprint(" ", input.Number)
		}
		return &sdk.CallToolResult{Content: []sdk.Content{&sdk.TextContent{Text: text}}, IsError: input.Fail}, nil, nil
	})
	handler := sdk.NewStreamableHTTPHandler(func(*http.Request) *sdk.Server { return server }, &sdk.StreamableHTTPOptions{Stateless: true, JSONResponse: true})
	listener := httptest.NewServer(handler)
	t.Cleanup(listener.Close)
	return listener.URL
}

func TestACallGivesTheToolResultWithTheShellOutputInItsArguments(t *testing.T) {
	c := start(t, `
[[prompts]]
shell = "echo seeds"
call = { tool = "echo", arguments = { text = "Sell {shell}." } }

[[prompts]]
call = { tool = "echo", arguments = { text = "No such issue.", fail = true } }

[[prompts]]
list_tools = true
`)
	url := mcpServer(t)
	if err := c.newSession(t, url); err != nil {
		t.Fatal(err)
	}

	sell, _ := c.prompt(t, "Sell.")
	failed, _ := c.prompt(t, "Fail.")
	list, _ := c.prompt(t, "List.")

	if sell != "Sell seeds.|seeds\nexit 0" {
		t.Errorf("reply = %q", sell)
	}
	if failed != "error: No such issue." {
		t.Errorf("reply = %q", failed)
	}
	var tools sdk.ListToolsResult
	if err := json.Unmarshal([]byte(list), &tools); err != nil || len(tools.Tools) != 1 || tools.Tools[0].Name != "echo" {
		t.Errorf("reply = %q", list)
	}
	written, err := os.ReadFile(filepath.Join(c.dir, "mcp_url"))
	if err != nil || string(written) != url {
		t.Errorf("mcp_url = %q, %v", written, err)
	}
}

func TestAThenCallRunsAfterTheCallOfTheSameTurn(t *testing.T) {
	c := start(t, `
[[prompts]]
call = { tool = "echo", arguments = { text = "First." } }
then = { tool = "echo", arguments = { text = "Second." } }
`)
	if err := c.newSession(t, mcpServer(t)); err != nil {
		t.Fatal(err)
	}

	reply, _ := c.prompt(t, "Go.")

	if reply != "First.|Second." {
		t.Errorf("reply = %q", reply)
	}
}

func TestAnArgumentThatIsOnlyTheShellOutputIsANumberWhenTheOutputIsANumber(t *testing.T) {
	c := start(t, `
[[prompts]]
shell = "echo 42"
call = { tool = "echo", arguments = { text = "Number", number = "{shell}" } }
`)
	if err := c.newSession(t, mcpServer(t)); err != nil {
		t.Fatal(err)
	}

	reply, _ := c.prompt(t, "Number.")

	if reply != "Number 42|42\nexit 0" {
		t.Errorf("reply = %q", reply)
	}
}

func TestTheAgentListsTheToolsAfterTheNewSession(t *testing.T) {
	c := start(t, "")
	listed := make(chan struct{}, 1)
	server := sdk.NewServer(&sdk.Implementation{Name: "test", Version: "0.1.0"}, nil)
	server.AddReceivingMiddleware(func(next sdk.MethodHandler) sdk.MethodHandler {
		return func(ctx context.Context, method string, req sdk.Request) (sdk.Result, error) {
			if method == "tools/list" {
				listed <- struct{}{}
			}
			return next(ctx, method, req)
		}
	})
	handler := sdk.NewStreamableHTTPHandler(func(*http.Request) *sdk.Server { return server }, &sdk.StreamableHTTPOptions{Stateless: true, JSONResponse: true})
	listener := httptest.NewServer(handler)
	t.Cleanup(listener.Close)

	if err := c.newSession(t, listener.URL); err != nil {
		t.Fatal(err)
	}

	select {
	case <-listed:
	case <-time.After(time.Minute):
		t.Error("the agent sent no tools/list")
	}
}

func TestAnErrorEndsTheTurnWithTheScriptError(t *testing.T) {
	c := start(t, `
[[prompts]]
reply = ["Partial work."]
error = { code = -32000, message = "Usage limit", data = { resets = "18:00" } }
`)

	_, err := c.send("Work.")

	var scripted *acp.RequestError
	if !errors.As(err, &scripted) || scripted.Error() != `{"code":-32000,"message":"Usage limit","data":{"resets":"18:00"}}` {
		t.Errorf("error = %v", err)
	}
	if reply := messages(c.takeUpdates()); reply != "Partial work." {
		t.Errorf("reply = %q", reply)
	}
}

func TestTheAccessCheckPromptEndsWithNoReplyAndTakesNoOrderedPrompt(t *testing.T) {
	c := start(t, `
[[prompts]]
reply = ["First."]
`)

	check, stopReason := c.prompt(t, "Reply with the word OK.")
	work, _ := c.prompt(t, "Work.")

	if check != "" || stopReason != "end_turn" {
		t.Errorf("check = %q, stop reason = %q", check, stopReason)
	}
	if work != "First." {
		t.Errorf("work = %q", work)
	}
}

func TestAWhenTextThatIsNotEmptyEndsTheAccessCheckWithItsError(t *testing.T) {
	c := start(t, `
[[prompts]]
when = "the word OK"
error = { code = -32603, message = "no API key" }
`)

	_, err := c.send("Reply with the word OK.")

	var scripted *acp.RequestError
	if !errors.As(err, &scripted) || scripted.Code != -32603 {
		t.Errorf("error = %v", err)
	}
}

func TestAHangEndsAtTheCancel(t *testing.T) {
	c := start(t, `
[[prompts]]
reply = ["Waiting."]
hang = true
`)
	done := make(chan string)
	go func() {
		stopReason, _ := c.send("Wait.")
		done <- stopReason
	}()
	deadline := time.Now().Add(time.Minute)
	for len(c.updatesNow()) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}

	if err := c.conn.SendNotification(context.Background(), acp.AgentMethodSessionCancel, map[string]any{"sessionId": "fake-session"}); err != nil {
		t.Fatal(err)
	}

	if stopReason := <-done; stopReason != "cancelled" {
		t.Errorf("stop reason = %s", stopReason)
	}
}

func (c *client) updatesNow() []map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.updates
}

func TestALoginRequiredRefusesTheSessionUntilALoginWorks(t *testing.T) {
	refusing := start(t, "login_required = true\n")
	var response map[string]any

	err := refusing.newSession(t, "")
	var refused *acp.RequestError
	if !errors.As(err, &refused) || refused.Code != -32000 {
		t.Errorf("session error = %v", err)
	}
	err = refusing.call(t, acp.AgentMethodAuthenticate, map[string]any{"methodId": "login"}, &response)
	if !errors.As(err, &refused) || refused.Error() != `{"code":-32603,"message":"Internal error","data":"Onboarding failed: Timed out waiting for the authentication flow to complete."}` {
		t.Errorf("login error = %v", err)
	}

	working := start(t, "login_required = true\nlogin_works = true\n")
	if err := working.call(t, acp.AgentMethodAuthenticate, map[string]any{"methodId": "login"}, &response); err != nil {
		t.Fatal(err)
	}
	if err := working.newSession(t, ""); err != nil {
		t.Errorf("session error = %v", err)
	}
}

func TestAScriptWithAnUnknownKeyFails(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agent.toml")
	if err := os.WriteFile(path, []byte("[[prompts]]\nanswer = \"Hi.\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	err := Serve(path, strings.NewReader(""), io.Discard)

	if err == nil || !strings.Contains(err.Error(), "answer") {
		t.Errorf("error = %v", err)
	}
}

func TestALaterSendsItsUpdatesAfterTheResponse(t *testing.T) {
	c := start(t, `
[[prompts]]
reply = ["first"]
later = { after = "100ms", updates = ['{"sessionUpdate": "plan", "entries": []}'] }

[[prompts]]
reply = ["second"]
`)

	reply, _ := c.prompt(t, "Go.")

	if reply != "first" {
		t.Errorf("reply = %q", reply)
	}
	if updates := c.updatesNow(); len(updates) != 0 {
		t.Errorf("updates at the response = %+v", updates)
	}
	deadline := time.Now().Add(time.Minute)
	for len(c.updatesNow()) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if updates := c.takeUpdates(); len(updates) != 1 || updates[0]["sessionUpdate"] != "plan" {
		t.Errorf("updates = %+v", updates)
	}
	if reply, _ := c.prompt(t, "Again."); reply != "second" {
		t.Errorf("second reply = %q", reply)
	}
}

func TestALaterWithWaitForSendsItsUpdatesOnlyAfterTheFileExists(t *testing.T) {
	gate := filepath.Join(t.TempDir(), "go")
	c := start(t, `
[[prompts]]
reply = ["first"]
later = { wait_for = '`+gate+`', updates = ['{"sessionUpdate": "plan", "entries": []}'] }
`)

	c.prompt(t, "Go.")

	time.Sleep(100 * time.Millisecond)
	if updates := c.updatesNow(); len(updates) != 0 {
		t.Errorf("updates before the file = %+v", updates)
	}
	if err := os.WriteFile(gate, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(time.Minute)
	for len(c.updatesNow()) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if updates := c.takeUpdates(); len(updates) != 1 || updates[0]["sessionUpdate"] != "plan" {
		t.Errorf("updates = %+v", updates)
	}
}

func TestAPromptAfterALaterWithAbsorbGetsItsUpdatesAndNoResponseBeforeTheCancel(t *testing.T) {
	c := start(t, `
[[prompts]]
reply = ["first"]
later = { updates = ['{"sessionUpdate": "plan", "entries": []}'], absorb = true }

[[prompts]]
reply = ["second"]
`)
	c.prompt(t, "Go.")
	time.Sleep(100 * time.Millisecond)
	if updates := c.updatesNow(); len(updates) != 0 {
		t.Fatalf("updates before the next prompt = %+v", updates)
	}
	done := make(chan string)
	go func() {
		stopReason, _ := c.send("Absorbed.")
		done <- stopReason
	}()
	deadline := time.Now().Add(time.Minute)
	for len(c.updatesNow()) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if updates := c.takeUpdates(); len(updates) != 1 || updates[0]["sessionUpdate"] != "plan" {
		t.Fatalf("updates = %+v", updates)
	}

	select {
	case stopReason := <-done:
		t.Fatalf("the absorbed prompt got the response %q", stopReason)
	case <-time.After(300 * time.Millisecond):
	}
	if err := c.conn.SendNotification(context.Background(), acp.AgentMethodSessionCancel, map[string]any{"sessionId": "fake-session"}); err != nil {
		t.Fatal(err)
	}

	if stopReason := <-done; stopReason != "cancelled" {
		t.Errorf("stop reason = %q", stopReason)
	}
	if reply, _ := c.prompt(t, "Again."); reply != "second" {
		t.Errorf("reply after the cancel = %q", reply)
	}
}

// rawAgent serves a script with two hanging prompts, "first" and "second", to a client that writes the input lines
// itself. The responses to its requests come in responses.
type rawAgent struct {
	input     io.Writer
	responses chan map[string]any
	updates   chan struct{}
}

func startRawAgent(t *testing.T) *rawAgent {
	t.Helper()
	path := filepath.Join(t.TempDir(), "claude-agent-acp.toml")
	script := `
[[prompts]]
when = "first"
reply = ["running"]
hang = true

[[prompts]]
when = "second"
reply = ["running"]
hang = true
`
	if err := os.WriteFile(path, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	agentIn, input := io.Pipe()
	output, agentOut := io.Pipe()
	go func() { _ = Serve(path, agentIn, agentOut) }()
	t.Cleanup(func() { _ = input.Close() })
	a := &rawAgent{input: input, responses: make(chan map[string]any, 2), updates: make(chan struct{}, 2)}
	go func() {
		decoder := json.NewDecoder(output)
		for {
			var message map[string]any
			if decoder.Decode(&message) != nil {
				return
			}
			if message["method"] == "session/update" {
				a.updates <- struct{}{}
			} else if _, ok := message["id"]; ok && message["method"] == nil {
				a.responses <- message
			}
		}
	}()
	return a
}

func (a *rawAgent) write(t *testing.T, lines ...string) {
	t.Helper()
	if _, err := io.WriteString(a.input, strings.Join(lines, "")); err != nil {
		t.Fatal(err)
	}
}

func rawPrompt(id int, text string) string {
	return fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":"session/prompt","params":{"sessionId":"fake-session","prompt":[{"type":"text","text":%q}]}}`+"\n", id, text)
}

const (
	rawCancel        = `{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"fake-session"}}` + "\n"
	rawCancelRequest = `{"jsonrpc":"2.0","method":"$/cancel_request","params":{"requestId":1}}` + "\n"
)

// response waits for the next response and requires its id and stop reason. An empty stopReason accepts an error response.
func (a *rawAgent) response(t *testing.T, id int, stopReason string) {
	t.Helper()
	select {
	case response := <-a.responses:
		if response["id"] != float64(id) {
			t.Fatalf("response = %+v, want id %d", response, id)
		}
		if stopReason == "" {
			return
		}
		result, _ := response["result"].(map[string]any)
		if result["stopReason"] != stopReason {
			t.Fatalf("response = %+v, want stop reason %s", response, stopReason)
		}
	case <-time.After(time.Minute):
		t.Fatalf("no response with id %d", id)
	}
}

// running waits until a turn sends its update.
func (a *rawAgent) running(t *testing.T) {
	t.Helper()
	select {
	case <-a.updates:
	case <-time.After(time.Minute):
		t.Fatal("no turn runs")
	}
}

func (a *rawAgent) requireNoResponse(t *testing.T) {
	t.Helper()
	select {
	case response := <-a.responses:
		t.Fatalf("unexpected response: %+v", response)
	case <-time.After(300 * time.Millisecond):
	}
}

func TestACancelEndsNoTurnWhoseRequestCameAfterItInTheInput(t *testing.T) {
	a := startRawAgent(t)
	a.write(t, rawPrompt(1, "first"))
	a.running(t)
	a.write(t, rawCancel+rawCancelRequest+rawPrompt(2, "second"))

	a.response(t, 1, "")
	a.requireNoResponse(t)
	a.write(t, rawCancel)

	a.response(t, 2, "cancelled")
}

func TestACancelEndsTheTurnThatRunsWhenItsRequestCameBeforeTheCancelInTheSameRead(t *testing.T) {
	a := startRawAgent(t)
	a.write(t, rawPrompt(1, "first"))
	a.running(t)
	a.write(t, rawCancel+rawPrompt(2, "second"))

	a.response(t, 1, "cancelled")
	a.requireNoResponse(t)
	a.write(t, rawCancel)

	a.response(t, 2, "cancelled")
}

func TestACancelEndsTheTurnOfARequestThatCameBeforeItInTheSameReadAlsoWhenTheCancelRunsFirst(t *testing.T) {
	a := startRawAgent(t)
	a.write(t, rawPrompt(1, "first")+rawCancel)

	a.response(t, 1, "cancelled")
	a.running(t)
	a.write(t, rawPrompt(2, "second"))
	a.running(t)
	a.requireNoResponse(t)
	a.write(t, rawCancel)

	a.response(t, 2, "cancelled")
}

func TestAThenStartsItsLaterAfterTheUpdatesOfTheLater(t *testing.T) {
	gate := filepath.Join(t.TempDir(), "go")
	c := start(t, `
[[prompts]]
reply = ["first"]
later = { after = "10ms", updates = ['{"sessionUpdate": "plan", "entries": []}'], then = { wait_for = '`+gate+`', updates = ['{"sessionUpdate": "usage_update", "used": 1, "size": 2}'] } }
`)

	c.prompt(t, "Go.")

	deadline := time.Now().Add(time.Minute)
	for len(c.updatesNow()) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(100 * time.Millisecond)
	if updates := c.takeUpdates(); len(updates) != 1 || updates[0]["sessionUpdate"] != "plan" {
		t.Fatalf("updates before the file = %+v", updates)
	}
	if err := os.WriteFile(gate, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for len(c.updatesNow()) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if updates := c.takeUpdates(); len(updates) != 1 || updates[0]["sessionUpdate"] != "usage_update" {
		t.Errorf("updates after the file = %+v", updates)
	}
}
