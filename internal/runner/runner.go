// Package runner starts an agent session of a Harness through ACP, fetches the bare clones of the repositories with
// their worktrees, and runs the local check of a worktree.
package runner

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/coder/acp-go-sdk"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
)

// Program gives the ACP program of harness.
func Program(harness config.Harness) string {
	switch harness {
	case config.Antigravity:
		return "agy_acp_server"
	case config.Devin:
		return "devin"
	case config.DSH:
		return "dsh"
	case config.Codex:
		return "codex-acp"
	}
	return "claude-agent-acp"
}

// The modes that run each tool with no permission request. Devin and dsh have no mode option.
var fullAutoModes = map[config.Harness]string{
	config.ClaudeCode:  "bypassPermissions",
	config.Antigravity: "yolo",
	config.Codex:       "agent-full-access",
}

// The ACP error code of session/new when the agent needs a login.
const authRequired = -32000

// StartTimeout is the time that the ACP requests of a start have: initialize and session/new, and the requests of
// Configure. A start of a Harness on a loaded machine takes seconds, so a start that reaches this time has hung.
var StartTimeout = 5 * time.Minute

// steeringMethod is the request of claude-agent-acp that puts a message into a running turn.
const steeringMethod = "_session/steering"

var errStartTimeout = errors.New("the start took longer than")

// antigravityStart has one slot. Each start of Antigravity refreshes its Google login and replaces the login in the
// macOS keychain with a delete and then an add. A process that reads the keychain between the two finds no login and
// waits for a browser login, so the start never answers. Thus the starts of Antigravity run one after the other.
var antigravityStart = make(chan struct{}, 1)

// ghURLEnv is the environment variable of an agent process that gives the URL of the token of its gh.
const ghURLEnv = "MOBIUS_GH_SESSION_URL"

// ghMarkEnv is the environment variable of an agent process that gives the mark line that its gh adds to each body.
const ghMarkEnv = "MOBIUS_GH_MARK"

// contextWindowEnv is the environment variable of a Claude Code process that sets its auto-compact window in tokens.
const contextWindowEnv = "CLAUDE_CODE_AUTO_COMPACT_WINDOW"

// shortCacheEnv is the environment variable of a Claude Code process that sets the lifetime of its prompt cache to
// 5 minutes. The default lifetime is 1 hour, which costs more for each written token.
const shortCacheEnv = "FORCE_PROMPT_CACHING_5M"

func agentEnv(dataDir string) string {
	return filepath.Join(dataDir, "agent-env")
}

// Prepare writes the agent environment below dataDir. The gh and the mobius-port of the agent environment are links to
// this program, and this program runs GH when its name is gh and Port when its name is mobius-port.
func Prepare(dataDir string) error {
	agentEnv := agentEnv(dataDir)
	for _, dir := range []string{"gh-config", "bin"} {
		if err := os.MkdirAll(filepath.Join(agentEnv, dir), 0o750); err != nil {
			return err
		}
	}
	// An empty helper clears the credential helpers of the system git config.
	if err := os.WriteFile(filepath.Join(agentEnv, "gitconfig"), []byte("[credential]\n\thelper =\n"), 0o600); err != nil {
		return err
	}
	self, err := os.Executable()
	if err != nil {
		return err
	}
	for _, name := range []string{"gh", "mobius-port"} {
		link := filepath.Join(agentEnv, "bin", name)
		if err := os.Remove(link); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		if err := os.Symlink(self, link); err != nil {
			return err
		}
	}
	return nil
}

// Missing gives each of programs that is not on path.
func Missing(path string, programs ...string) []string {
	var missing []string
	for _, program := range programs {
		if Find(program, path) == "" {
			missing = append(missing, program)
		}
	}
	return missing
}

// Find gives the first executable file of program on path, or "" when path has no such file.
func Find(program, path string) string {
	for _, dir := range filepath.SplitList(path) {
		file := filepath.Join(dir, program)
		if info, err := os.Stat(file); err == nil && executable(info) {
			return file
		}
	}
	return ""
}

func executable(info fs.FileInfo) bool {
	return info.Mode().IsRegular() && info.Mode().Perm()&0o111 != 0
}

// FindGH gives the first gh on path that is not this program, or "" when path has no such gh.
// The gh of the agent environment is this program, so FindGH never gives it.
func FindGH(path string) string {
	self, err := os.Executable()
	if err != nil {
		return ""
	}
	selfInfo, err := os.Stat(self)
	if err != nil {
		return ""
	}
	for _, dir := range filepath.SplitList(path) {
		file := filepath.Join(dir, "gh")
		if info, err := os.Stat(file); err == nil && executable(info) && !os.SameFile(info, selfInfo) {
			return file
		}
	}
	return ""
}

// AgentPath gives the PATH of an agent process: the bin of the agent environment in dataDir, then path.
func AgentPath(dataDir, path string) string {
	return filepath.Join(agentEnv(dataDir), "bin") + string(filepath.ListSeparator) + path
}

func command(ctx context.Context, file, cwd, dataDir, path, ghTokenURL, ghMark, portURL string) *exec.Cmd {
	agentEnv := agentEnv(dataDir)
	cmd := exec.CommandContext(ctx, file)
	cmd.Dir = cwd
	cmd.Env = slices.DeleteFunc(os.Environ(), func(entry string) bool {
		return strings.HasPrefix(entry, "GH_TOKEN=") || strings.HasPrefix(entry, "GITHUB_TOKEN=") || strings.HasPrefix(entry, ghURLEnv+"=") || strings.HasPrefix(entry, ghMarkEnv+"=") || strings.HasPrefix(entry, portURLEnv+"=") || strings.HasPrefix(entry, contextWindowEnv+"=") || strings.HasPrefix(entry, shortCacheEnv+"=") || strings.HasPrefix(entry, markEnv+"=")
	})
	cmd.Env = append(cmd.Env,
		"GH_CONFIG_DIR="+filepath.Join(agentEnv, "gh-config"),
		"GIT_CONFIG_GLOBAL="+filepath.Join(agentEnv, "gitconfig"),
		"GIT_TERMINAL_PROMPT=0",
		"PATH="+AgentPath(dataDir, path),
	)
	if ghTokenURL != "" {
		cmd.Env = append(cmd.Env, ghURLEnv+"="+ghTokenURL)
	}
	if ghMark != "" {
		cmd.Env = append(cmd.Env, ghMarkEnv+"="+ghMark)
	}
	if portURL != "" {
		cmd.Env = append(cmd.Env, portURLEnv+"="+portURL)
	}
	return cmd
}

// Session is one ACP session of a Harness.
type Session struct {
	harness config.Harness
	conn    *acp.Connection
	id      acp.SessionId
	options []acp.SessionConfigOption
	images  bool
	// steering tells that the agent declared _meta.steering.supported in its initialize response.
	steering bool
	cmd      *exec.Cmd
	stop     context.CancelFunc
	// mu guards updates and auth.
	mu sync.Mutex
	// updates receives each session/update notification.
	updates func(json.RawMessage, bool)
	// auth receives each account notification. Until SetAuth, pending holds the last one.
	auth    func(AuthStatus)
	pending *AuthStatus
}

// Image is an image of a prompt.
type Image struct {
	MIMEType string
	Data     []byte
}

func harnessCommand(ctx context.Context, harness config.Harness, contextLimit int, shortCache bool, cwd, dataDir, path, ghTokenURL, ghMark, portURL string) (*exec.Cmd, error) {
	program := Program(harness)
	file := Find(program, path)
	if file == "" {
		return nil, fmt.Errorf("%s is not on PATH", program)
	}
	cmd := command(ctx, file, cwd, dataDir, path, ghTokenURL, ghMark, portURL)
	switch harness {
	case config.Devin:
		cmd.Args = append(cmd.Args, "acp")
	case config.DSH:
		cmd.Args = append(cmd.Args, "--profile", "acp")
		// Mobius cannot know the folders that a session must write, so the shell of dsh has no sandbox.
		cmd.Env = append(cmd.Env, "DSH_PERMISSION_MODE=danger-full-access")
	case config.Codex:
		cmd.Env = append(cmd.Env, "NO_BROWSER=1")
	}
	if harness.HasContextLimit() && contextLimit > 0 {
		cmd.Env = append(cmd.Env, contextWindowEnv+"="+strconv.Itoa(contextLimit))
	}
	if shortCache && harness == config.ClaudeCode {
		cmd.Env = append(cmd.Env, shortCacheEnv+"=1")
	}
	// The agent leads its own process group, so the end of ctx also stops the processes of its tools that stay in the
	// group. The mark finds the other processes at the end of the session.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	addMark(cmd)
	return cmd, nil
}

// connect starts cmd and gives the ACP connection to its stdin and stdout.
func connect(cmd *exec.Cmd, updates func(json.RawMessage, bool), auth func(AuthStatus)) (*acp.Connection, error) {
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	w := &wire{src: stdout}
	return acp.NewConnection(handler(updates, auth, w), w.stdin(stdin), w), nil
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

// Start starts the agent of harness in cwd with the Mobius MCP server at mcpURL, and then the MCP servers of servers in
// their order, and opens a session.
// With an empty mcpURL, the session has no Mobius MCP server.
// It gives the params of each session/update notification to updates, as the agent sent them. The second argument is
// true when the agent wrote the notification after the response to the last prompt.
// With chrome true, the session starts Claude Code with the flag --chrome.
// The gh of the agent gets its token from ghTokenURL. With an empty ghTokenURL, the gh of the agent refuses to run.
// The mobius-port of the agent gets its ports from portURL. With an empty portURL, it refuses to run.
func Start(ctx context.Context, harness config.Harness, contextLimit int, shortCache, chrome bool, cwd, dataDir, path, mcpURL string, servers []MCPServer, ghTokenURL, ghMark, portURL string, updates func(json.RawMessage, bool)) (*Session, error) {
	if harness == config.Antigravity {
		select {
		case antigravityStart <- struct{}{}:
			defer func() { <-antigravityStart }()
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	program := Program(harness)
	processCtx, stop := context.WithCancel(context.Background())
	cmd, err := harnessCommand(processCtx, harness, contextLimit, shortCache, cwd, dataDir, path, ghTokenURL, ghMark, portURL)
	if err != nil {
		stop()
		return nil, err
	}
	session := &Session{harness: harness, cmd: cmd, stop: stop, updates: updates}
	conn, err := connect(cmd, session.receive, session.receiveAuth)
	if err != nil {
		stop()
		return nil, fmt.Errorf("%s: %w", program, err)
	}
	session.conn = conn
	if err := session.limited(ctx, func(ctx context.Context) error { return session.open(ctx, cwd, mcpURL, servers, chrome) }); err != nil {
		session.Close()
		if errors.Is(err, errStartTimeout) {
			return nil, err
		}
		return nil, fmt.Errorf("%s: %w", program, withoutSecrets(describe(err), servers))
	}
	return session, nil
}

// limited runs request with ctx limited to StartTimeout. When only the limit ends it, limited gives errStartTimeout.
func (s *Session) limited(ctx context.Context, request func(context.Context) error) error {
	limit, cancel := context.WithTimeout(ctx, StartTimeout)
	defer cancel()
	err := request(limit)
	if err != nil && ctx.Err() == nil && limit.Err() != nil {
		return fmt.Errorf("%s: %w %s", Program(s.harness), errStartTimeout, StartTimeout)
	}
	return err
}

// LogInAntigravity starts the Google login of Antigravity when Antigravity is not logged in.
// Antigravity has no login command. Its login is the ACP method authenticate, which writes
// a Google link to stderr and waits 300 s for the browser. LogInAntigravity gives false
// when Antigravity is already logged in.
func LogInAntigravity(ctx context.Context, cwd, dataDir, path string) (bool, error) {
	processCtx, stop := context.WithCancel(context.Background())
	defer stop()
	cmd, err := harnessCommand(processCtx, config.Antigravity, 0, false, cwd, dataDir, path, "", "", "")
	if err != nil {
		return false, err
	}
	cmd.Stderr = os.Stderr
	conn, err := connect(cmd, func(json.RawMessage, bool) {}, func(AuthStatus) {})
	if err != nil {
		return false, err
	}
	defer func() {
		stop()
		// The kill ends the agent, so Wait gives an error that tells nothing new.
		_ = cmd.Wait()
		_ = stopMarked(markOf(cmd))
	}()
	if _, err := acp.SendRequest[acp.InitializeResponse](conn, ctx, acp.AgentMethodInitialize, acp.InitializeRequest{ProtocolVersion: acp.ProtocolVersionNumber}); err != nil {
		return false, describe(err)
	}
	_, err = acp.SendRequest[acp.NewSessionResponse](conn, ctx, acp.AgentMethodSessionNew, acp.NewSessionRequest{Cwd: cwd, McpServers: []acp.McpServer{}})
	var requestErr *acp.RequestError
	if !errors.As(err, &requestErr) || requestErr.Code != authRequired {
		return false, describe(err)
	}
	if _, err := acp.SendRequest[acp.AuthenticateResponse](conn, ctx, acp.AgentMethodAuthenticate, acp.AuthenticateRequest{MethodId: "oauth-personal"}); err != nil {
		return false, describe(err)
	}
	return true, nil
}

type acpError struct {
	err  *acp.RequestError
	text string
}

func (e *acpError) Error() string {
	return e.text
}

func (e *acpError) Unwrap() error {
	return e.err
}

// describe gives the message and the data of an ACP error.
func describe(err error) error {
	var requestErr *acp.RequestError
	if !errors.As(err, &requestErr) {
		return err
	}
	if len(requestErr.Data) == 0 || string(requestErr.Data) == "null" {
		return &acpError{err: requestErr, text: requestErr.Message}
	}
	return &acpError{err: requestErr, text: fmt.Sprintf("%s %s", requestErr.Message, requestErr.Data)}
}

func (s *Session) open(ctx context.Context, cwd, mcpURL string, more []MCPServer, chrome bool) error {
	initialized, err := acp.SendRequest[acp.InitializeResponse](s.conn, ctx, acp.AgentMethodInitialize, acp.InitializeRequest{ProtocolVersion: acp.ProtocolVersionNumber})
	if err != nil {
		return err
	}
	s.images = initialized.AgentCapabilities.PromptCapabilities.Image
	var steering struct {
		Supported bool `json:"supported"`
	}
	_ = initialized.Meta.Get("steering", &steering)
	s.steering = steering.Supported
	servers := []acp.McpServer{}
	if mcpURL != "" {
		servers = append(servers, acp.McpServer{Http: &acp.McpServerHttpInline{
			Name:    "mobius",
			Url:     mcpURL,
			Headers: []acp.HttpHeader{},
		}})
	}
	for _, server := range more {
		servers = append(servers, acpServer(server))
	}
	request := acp.NewSessionRequest{Cwd: cwd, McpServers: servers}
	if s.harness == config.ClaudeCode {
		// The flag settings tier replaces remoteControlAtStartup in the user settings and keeps all other user settings.
		options := map[string]any{
			"settings": map[string]any{"remoteControlAtStartup": false},
		}
		if chrome {
			// The adapter gives extraArgs to the SDK, which turns a null value into a flag with no value.
			options["extraArgs"] = map[string]any{"chrome": nil}
		}
		meta, err := acp.NewMeta(map[string]any{"claudeCode": map[string]any{"options": options}})
		if err != nil {
			return err
		}
		request.Meta = meta
	}
	response, err := acp.SendRequest[acp.NewSessionResponse](s.conn, ctx, acp.AgentMethodSessionNew, request)
	if err != nil {
		return err
	}
	s.id = response.SessionId
	s.options = response.ConfigOptions
	return nil
}

func acpServer(server MCPServer) acp.McpServer {
	if server.Command != "" {
		env := []acp.EnvVariable{}
		for _, pair := range server.Env {
			env = append(env, acp.EnvVariable{Name: pair.Name, Value: pair.Value})
		}
		return acp.McpServer{Stdio: &acp.McpServerStdio{Name: server.Name, Command: server.Command, Args: server.Args, Env: env}}
	}
	headers := []acp.HttpHeader{}
	for _, pair := range server.Headers {
		headers = append(headers, acp.HttpHeader{Name: pair.Name, Value: pair.Value})
	}
	return acp.McpServer{Http: &acp.McpServerHttpInline{Name: server.Name, Url: server.URL, Headers: headers}}
}

// escapeDepth is the number of JSON escapes that withoutSecrets removes from a value. An agent that quotes the request
// in its error escapes the value once, and describe escapes it again.
const escapeDepth = 3

// withoutSecrets gives an error with the text of err, with each header value and each environment value of servers
// removed, also in the JSON-escaped forms. With servers, the text names them by their names.
func withoutSecrets(err error, servers []MCPServer) error {
	if len(servers) == 0 {
		return err
	}
	var secrets []string
	names := make([]string, 0, len(servers))
	for _, server := range servers {
		names = append(names, server.Name)
		for _, pair := range slices.Concat(server.Headers, server.Env) {
			if pair.Value != "" {
				secrets = append(secrets, escapedForms(pair.Value)...)
			}
		}
	}
	slices.SortFunc(secrets, func(a, b string) int { return len(b) - len(a) })
	text := err.Error()
	for _, secret := range secrets {
		text = strings.ReplaceAll(text, secret, "***")
	}
	return fmt.Errorf("%s (MCP servers: %s)", text, strings.Join(names, ", "))
}

// escapedForms gives value and its forms after one to escapeDepth JSON escapes. Each escape can be with or with no
// escape of <, > and &, because the agent and describe can be of different languages.
func escapedForms(value string) []string {
	forms := []string{value}
	level := []string{value}
	for range escapeDepth {
		var next []string
		for _, form := range level {
			for _, html := range []bool{true, false} {
				var encoded strings.Builder
				encoder := json.NewEncoder(&encoded)
				encoder.SetEscapeHTML(html)
				// A string always encodes.
				_ = encoder.Encode(form)
				escaped := strings.TrimSuffix(encoded.String(), "\n")
				next = append(next, escaped[1:len(escaped)-1])
			}
		}
		forms = append(forms, next...)
		level = next
	}
	return forms
}

// ID gives the ACP session id.
func (s *Session) ID() string {
	return string(s.id)
}

// Choices are the values of a session option and its current value.
type Choices struct {
	Values  []string
	Current string
}

// Models gives the model choices. They have no values when the session has no model option.
func (s *Session) Models() Choices {
	return s.choices(acp.SessionConfigOptionCategoryModel)
}

// Efforts gives the effort choices. They have no values when the session has no thought_level option.
func (s *Session) Efforts() Choices {
	return s.choices(acp.SessionConfigOptionCategoryThoughtLevel)
}

func (s *Session) choices(category acp.SessionConfigOptionCategory) Choices {
	option := s.option(category)
	if option == nil {
		return Choices{}
	}
	choices := Choices{Values: values(option), Current: string(option.CurrentValue)}
	if s.harness == config.DSH && category == acp.SessionConfigOptionCategoryModel {
		for i, value := range choices.Values {
			choices.Values[i] = dshRouteModel(value)
		}
		choices.Current = dshRouteModel(choices.Current)
	}
	return choices
}

// dshRouteModel turns the JSON pair of a dsh model value into route/model. Other text stays as it is.
func dshRouteModel(value string) string {
	var pair []string
	if err := json.Unmarshal([]byte(value), &pair); err != nil || len(pair) != 2 {
		return value
	}
	return pair[0] + "/" + pair[1]
}

// dshValue turns route/model into the JSON pair that dsh uses as the model value.
func dshValue(routeModel string) string {
	route, model, _ := strings.Cut(routeModel, "/")
	text, _ := json.Marshal([]string{route, model})
	return string(text)
}

// SetModel sets the model. The effort choices follow the model.
func (s *Session) SetModel(ctx context.Context, model string) error {
	return s.limited(ctx, func(ctx context.Context) error {
		return s.set(ctx, acp.SessionConfigOptionCategoryModel, "model", model)
	})
}

// Configure sets the model, the effort when it is not empty, and the full auto mode.
func (s *Session) Configure(ctx context.Context, model, effort string) error {
	return s.limited(ctx, func(ctx context.Context) error { return s.configure(ctx, model, effort) })
}

func (s *Session) configure(ctx context.Context, model, effort string) error {
	if err := s.set(ctx, acp.SessionConfigOptionCategoryModel, "model", model); err != nil {
		return err
	}
	if effort != "" {
		if err := s.set(ctx, acp.SessionConfigOptionCategoryThoughtLevel, "thought_level", effort); err != nil {
			return err
		}
	}
	mode, ok := fullAutoModes[s.harness]
	if !ok {
		return nil
	}
	return s.set(ctx, acp.SessionConfigOptionCategoryMode, "mode", mode)
}

func (s *Session) option(category acp.SessionConfigOptionCategory) *acp.SessionConfigOptionSelect {
	for _, candidate := range s.options {
		if candidate.Select != nil && candidate.Select.Category != nil && *candidate.Select.Category == category {
			return candidate.Select
		}
	}
	return nil
}

func (s *Session) set(ctx context.Context, category acp.SessionConfigOptionCategory, name, value string) error {
	program := Program(s.harness)
	option := s.option(category)
	if option == nil {
		return fmt.Errorf("%s has no %s option", program, name)
	}
	values := s.choices(category).Values
	refused := fmt.Sprintf("%s refuses %s %q, it has: %s", program, name, value, strings.Join(values, ", "))
	if !slices.Contains(values, value) {
		return errors.New(refused)
	}
	if s.harness == config.DSH && category == acp.SessionConfigOptionCategoryModel {
		value = dshValue(value)
	}
	response, err := acp.SendRequest[acp.SetSessionConfigOptionResponse](s.conn, ctx, acp.AgentMethodSessionSetConfigOption, acp.SetSessionConfigOptionRequest{ValueId: &acp.SetSessionConfigOptionValueId{
		SessionId: s.id,
		ConfigId:  option.Id,
		Value:     acp.SessionConfigValueId(value),
	}})
	if err != nil {
		return fmt.Errorf("%s: %w", refused, err)
	}
	s.options = response.ConfigOptions
	return nil
}

func values(option *acp.SessionConfigOptionSelect) []string {
	var values []string
	if option.Options.Ungrouped != nil {
		for _, choice := range *option.Options.Ungrouped {
			values = append(values, string(choice.Value))
		}
	}
	if option.Options.Grouped != nil {
		for _, group := range *option.Options.Grouped {
			for _, choice := range group.Options {
				values = append(values, string(choice.Value))
			}
		}
	}
	return values
}

// ImagesSupported tells if the agent declared that it reads the images of a prompt.
func (s *Session) ImagesSupported() bool {
	return s.images
}

// PromptResult is the result of session/prompt.
type PromptResult struct {
	StopReason acp.StopReason `json:"stopReason"`
	// Usage is the raw usage field, a draft of ACP, or nil.
	Usage json.RawMessage `json:"usage"`
	// Meta is the raw _meta field, or nil.
	Meta json.RawMessage `json:"_meta"`
}

// Prompt sends text and then each image, and holds until the turn ends. The updates of the turn go to the updates
// function of Start before Prompt returns. A prompt with no text has no text block.
func (s *Session) Prompt(ctx context.Context, text string, images []Image) (PromptResult, error) {
	var blocks []acp.ContentBlock
	if text != "" {
		blocks = append(blocks, acp.TextBlock(text))
	}
	for _, image := range images {
		blocks = append(blocks, acp.ImageBlock(base64.StdEncoding.EncodeToString(image.Data), image.MIMEType))
	}
	return acp.SendRequest[PromptResult](s.conn, ctx, acp.AgentMethodSessionPrompt, acp.PromptRequest{SessionId: s.id, Prompt: blocks})
}

// Steering tells if the agent puts a message into a running turn with Steer.
func (s *Session) Steering() bool {
	return s.steering
}

// Steer puts text into the turn of the session that runs, and gives true when the agent took it. With no running turn,
// the agent changes nothing and Steer gives false. The request has the limit StartTimeout.
func (s *Session) Steer(ctx context.Context, text string) (bool, error) {
	var injected bool
	err := s.limited(ctx, func(ctx context.Context) error {
		response, err := acp.SendRequest[struct {
			Outcome string `json:"outcome"`
		}](s.conn, ctx, steeringMethod, map[string]any{
			"sessionId": s.id,
			"prompt":    []acp.ContentBlock{acp.TextBlock(text)},
			"_meta":     map[string]any{"steering": map[string]any{"idleBehavior": "promptRequired"}},
		})
		injected = response.Outcome == "injected"
		return err
	})
	return injected, err
}

// Cancel asks the agent to end the turn of the session that runs.
func (s *Session) Cancel(ctx context.Context) error {
	return s.conn.SendNotification(ctx, acp.AgentMethodSessionCancel, acp.CancelNotification{SessionId: s.id})
}

// SetUpdates makes the session send its session/update notifications to updates.
func (s *Session) SetUpdates(updates func(json.RawMessage, bool)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.updates = updates
}

// receive sends a session/update notification to the current updates function.
func (s *Session) receive(params json.RawMessage, late bool) {
	s.mu.Lock()
	updates := s.updates
	s.mu.Unlock()
	if updates != nil {
		updates(params, late)
	}
}

// Alive tells if the Harness process of the session runs.
func (s *Session) Alive() bool {
	select {
	case <-s.conn.Done():
		return false
	default:
		return true
	}
}

// Close ends the agent process and each process that the agent started.
func (s *Session) Close() {
	s.stop()
	// The kill ends the agent, so Wait gives an error that tells nothing new.
	_ = s.cmd.Wait()
	_ = stopMarked(markOf(s.cmd))
}

// handler gives the params of each session/update notification to updates, the account of each account notification to
// auth, and allows each permission request. The session gives the agent no file system and no terminal, so the agent
// must not call other methods.
func handler(updates func(json.RawMessage, bool), auth func(AuthStatus), w *wire) acp.MethodHandler {
	handled := 0
	return func(_ context.Context, method string, params json.RawMessage) (any, *acp.RequestError) {
		switch method {
		case authStatusMethod, extensionAuthStatusMethod:
			status, known, err := parseAuthStatus(method, params)
			if err != nil {
				return nil, acp.NewInvalidParams(err.Error())
			}
			if known {
				auth(status)
			}
			return nil, nil
		case acp.ClientMethodSessionUpdate:
			handled++
			updates(params, w.after(handled))
			return nil, nil
		case acp.ClientMethodSessionRequestPermission:
			var request acp.RequestPermissionRequest
			if err := json.Unmarshal(params, &request); err != nil {
				return nil, acp.NewInvalidParams(err.Error())
			}
			return acp.RequestPermissionResponse{Outcome: permission(request.Options)}, nil
		}
		return nil, acp.NewMethodNotFound(method)
	}
}

func permission(options []acp.PermissionOption) acp.RequestPermissionOutcome {
	for _, option := range options {
		if option.Kind == acp.PermissionOptionKindAllowOnce || option.Kind == acp.PermissionOptionKindAllowAlways {
			return acp.RequestPermissionOutcome{Selected: &acp.RequestPermissionOutcomeSelected{OptionId: option.OptionId}}
		}
	}
	return acp.RequestPermissionOutcome{Cancelled: &acp.RequestPermissionOutcomeCancelled{}}
}
