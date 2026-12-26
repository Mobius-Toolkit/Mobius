// Package runner calls the Bun server program for the agent sessions of the Harnesses, fetches the bare clones of the
// repositories with their worktrees, and runs the local check of a worktree. It keeps a small ACP client for the access
// check and for mobius init.
package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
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
// Configure and Steer. A start of a Harness on a loaded machine takes seconds, so a start that reaches this time has
// hung.
var StartTimeout = 5 * time.Minute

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

// Probe is one ACP session of a Harness that the access check, the model choices and mobius init use. It talks ACP to
// the Harness process itself, with no MCP server. The agent sessions of the engine run in the Bun server program.
type Probe struct {
	harness config.Harness
	conn    *acp.Connection
	id      acp.SessionId
	options []acp.SessionConfigOption
	cmd     *exec.Cmd
	stop    context.CancelFunc
}

func harnessCommand(ctx context.Context, harness config.Harness, cwd, dataDir, path string) (*exec.Cmd, error) {
	program := Program(harness)
	file := Find(program, path)
	if file == "" {
		return nil, fmt.Errorf("%s is not on PATH", program)
	}
	cmd := command(ctx, file, cwd, dataDir, path, "", "", "")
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
	// The agent leads its own process group, so the end of ctx also stops the processes of its tools that stay in the
	// group. The mark finds the other processes at the end of the session.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	addMark(cmd)
	return cmd, nil
}

// connect starts cmd and gives the ACP connection to its stdin and stdout.
func connect(cmd *exec.Cmd) (*acp.Connection, error) {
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
	return acp.NewConnection(handler, stdin, stdout), nil
}

// StartProbe starts the agent of harness in cwd with no MCP server, and opens a session.
func StartProbe(ctx context.Context, harness config.Harness, cwd, dataDir, path string) (*Probe, error) {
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
	cmd, err := harnessCommand(processCtx, harness, cwd, dataDir, path)
	if err != nil {
		stop()
		return nil, err
	}
	probe := &Probe{harness: harness, cmd: cmd, stop: stop}
	conn, err := connect(cmd)
	if err != nil {
		stop()
		return nil, fmt.Errorf("%s: %w", program, err)
	}
	probe.conn = conn
	if err := probe.limited(ctx, func(ctx context.Context) error { return probe.open(ctx, cwd) }); err != nil {
		probe.Close()
		if errors.Is(err, errStartTimeout) {
			return nil, err
		}
		return nil, fmt.Errorf("%s: %w", program, describe(err))
	}
	return probe, nil
}

// limited runs request with ctx limited to StartTimeout. When only the limit ends it, limited gives errStartTimeout.
func (p *Probe) limited(ctx context.Context, request func(context.Context) error) error {
	limit, cancel := context.WithTimeout(ctx, StartTimeout)
	defer cancel()
	err := request(limit)
	if err != nil && ctx.Err() == nil && limit.Err() != nil {
		return fmt.Errorf("%s: %w %s", Program(p.harness), errStartTimeout, StartTimeout)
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
	cmd, err := harnessCommand(processCtx, config.Antigravity, cwd, dataDir, path)
	if err != nil {
		return false, err
	}
	cmd.Stderr = os.Stderr
	conn, err := connect(cmd)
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

func (p *Probe) open(ctx context.Context, cwd string) error {
	if _, err := acp.SendRequest[acp.InitializeResponse](p.conn, ctx, acp.AgentMethodInitialize, acp.InitializeRequest{ProtocolVersion: acp.ProtocolVersionNumber}); err != nil {
		return err
	}
	request := acp.NewSessionRequest{Cwd: cwd, McpServers: []acp.McpServer{}}
	if p.harness == config.ClaudeCode {
		// The flag settings tier replaces remoteControlAtStartup in the user settings and keeps all other user settings.
		meta, err := acp.NewMeta(map[string]any{"claudeCode": map[string]any{"options": map[string]any{
			"settings": map[string]any{"remoteControlAtStartup": false},
		}}})
		if err != nil {
			return err
		}
		request.Meta = meta
	}
	response, err := acp.SendRequest[acp.NewSessionResponse](p.conn, ctx, acp.AgentMethodSessionNew, request)
	if err != nil {
		return err
	}
	p.id = response.SessionId
	p.options = response.ConfigOptions
	return nil
}

// Choices are the values of a session option and its current value.
type Choices struct {
	Values  []string
	Current string
}

// Models gives the model choices. They have no values when the session has no model option.
func (p *Probe) Models() Choices {
	return p.choices(acp.SessionConfigOptionCategoryModel)
}

// Efforts gives the effort choices. They have no values when the session has no thought_level option.
func (p *Probe) Efforts() Choices {
	return p.choices(acp.SessionConfigOptionCategoryThoughtLevel)
}

func (p *Probe) choices(category acp.SessionConfigOptionCategory) Choices {
	option := p.option(category)
	if option == nil {
		return Choices{}
	}
	choices := Choices{Values: values(option), Current: string(option.CurrentValue)}
	if p.harness == config.DSH && category == acp.SessionConfigOptionCategoryModel {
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
func (p *Probe) SetModel(ctx context.Context, model string) error {
	return p.limited(ctx, func(ctx context.Context) error {
		return p.set(ctx, acp.SessionConfigOptionCategoryModel, "model", model)
	})
}

// Configure sets the model, the effort when it is not empty, and the full auto mode.
func (p *Probe) Configure(ctx context.Context, model, effort string) error {
	return p.limited(ctx, func(ctx context.Context) error { return p.configure(ctx, model, effort) })
}

func (p *Probe) configure(ctx context.Context, model, effort string) error {
	if err := p.set(ctx, acp.SessionConfigOptionCategoryModel, "model", model); err != nil {
		return err
	}
	if effort != "" {
		if err := p.set(ctx, acp.SessionConfigOptionCategoryThoughtLevel, "thought_level", effort); err != nil {
			return err
		}
	}
	mode, ok := fullAutoModes[p.harness]
	if !ok {
		return nil
	}
	return p.set(ctx, acp.SessionConfigOptionCategoryMode, "mode", mode)
}

func (p *Probe) option(category acp.SessionConfigOptionCategory) *acp.SessionConfigOptionSelect {
	for _, candidate := range p.options {
		if candidate.Select != nil && candidate.Select.Category != nil && *candidate.Select.Category == category {
			return candidate.Select
		}
	}
	return nil
}

func (p *Probe) set(ctx context.Context, category acp.SessionConfigOptionCategory, name, value string) error {
	program := Program(p.harness)
	option := p.option(category)
	if option == nil {
		return fmt.Errorf("%s has no %s option", program, name)
	}
	values := p.choices(category).Values
	refused := fmt.Sprintf("%s refuses %s %q, it has: %s", program, name, value, strings.Join(values, ", "))
	if !slices.Contains(values, value) {
		return errors.New(refused)
	}
	if p.harness == config.DSH && category == acp.SessionConfigOptionCategoryModel {
		value = dshValue(value)
	}
	response, err := acp.SendRequest[acp.SetSessionConfigOptionResponse](p.conn, ctx, acp.AgentMethodSessionSetConfigOption, acp.SetSessionConfigOptionRequest{ValueId: &acp.SetSessionConfigOptionValueId{
		SessionId: p.id,
		ConfigId:  option.Id,
		Value:     acp.SessionConfigValueId(value),
	}})
	if err != nil {
		return fmt.Errorf("%s: %w", refused, err)
	}
	p.options = response.ConfigOptions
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

// PromptResult is the result of session/prompt.
type PromptResult struct {
	StopReason acp.StopReason `json:"stopReason"`
	// Usage is the raw usage field, a draft of ACP, or nil.
	Usage json.RawMessage `json:"usage"`
	// Meta is the raw _meta field, or nil.
	Meta json.RawMessage `json:"_meta"`
}

// Prompt sends text and holds until the turn ends.
func (p *Probe) Prompt(ctx context.Context, text string) (PromptResult, error) {
	return acp.SendRequest[PromptResult](p.conn, ctx, acp.AgentMethodSessionPrompt, acp.PromptRequest{SessionId: p.id, Prompt: []acp.ContentBlock{acp.TextBlock(text)}})
}

// Close ends the agent process and each process that the agent started.
func (p *Probe) Close() {
	p.stop()
	// The kill ends the agent, so Wait gives an error that tells nothing new.
	_ = p.cmd.Wait()
	_ = stopMarked(markOf(p.cmd))
}

// handler allows each permission request. The probe gives the agent no file system and no terminal, so the agent must
// not call other methods.
func handler(_ context.Context, method string, params json.RawMessage) (any, *acp.RequestError) {
	switch method {
	case acp.ClientMethodSessionUpdate:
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

func permission(options []acp.PermissionOption) acp.RequestPermissionOutcome {
	for _, option := range options {
		if option.Kind == acp.PermissionOptionKindAllowOnce || option.Kind == acp.PermissionOptionKindAllowAlways {
			return acp.RequestPermissionOutcome{Selected: &acp.RequestPermissionOutcomeSelected{OptionId: option.OptionId}}
		}
	}
	return acp.RequestPermissionOutcome{Cancelled: &acp.RequestPermissionOutcomeCancelled{}}
}
