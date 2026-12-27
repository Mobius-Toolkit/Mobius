package engine

import (
	"context"
	"database/sql"
	_ "embed"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/runner"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

//go:embed prompts/curator.md
var curatorPrompt string

// curatorEvery is the number of ended sessions of a repository, with no Curator session, that start a Curator.
const curatorEvery = 10

const (
	// curatorMaxText is the maximum number of characters of the text of one item in the prompt of the Curator.
	curatorMaxText = 1000
	// curatorMaxItems is the maximum number of items of each kind in the prompt of the Curator.
	curatorMaxItems = 20
	// curatorCut ends the text of an item that was cut to curatorMaxText characters.
	curatorCut = " (cut)"
	// curatorRepeatedFixRounds is the number of fix rounds of a task from which the Curator gets the task.
	curatorRepeatedFixRounds = 2
	// curatorMaxRounds is the maximum number of rounds of one task in the prompt of the Curator.
	curatorMaxRounds = 6
)

// maintenanceIssues is the maximum number of task issues that a Curator session creates.
const maintenanceIssues = 3

// curatorKey is the key in e.stops of the Worker of the Curator with this session id.
type curatorKey int64

type tellCuratorInput struct {
	Repository string `json:"repository"`
	Text       string `json:"text"`
}

type editMemoryInput struct {
	File   string `json:"file"`
	Old    string `json:"old"`
	New    string `json:"new"`
	Reason string `json:"reason"`
}

// maintenanceWorkstream gives the number of the maintenance Workstream of repository: the open Workstream with
// the maintenance setting and the lowest number. It gives 0 when repository has none.
func (e *Engine) maintenanceWorkstream(ctx context.Context, repository github.Repository) (int64, error) {
	number, err := e.queries.GetMaintenanceWorkstream(ctx, repository.FullName)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	return number, err
}

// organizationMaintenance gives the maintenance Workstream of the organization: the issue repository, and the number of
// its maintenance Workstream, or 0 when it has none. It gives a refusal when Mobius has no issue repository for the
// organization.
func (e *Engine) organizationMaintenance(ctx context.Context, organization string) (issueAt, error) {
	repository, err := e.workstreamRepository(ctx, organization)
	if err != nil {
		return issueAt{}, err
	}
	number, err := e.maintenanceWorkstream(ctx, repository)
	return issueAt{repository, number}, err
}

// startCuratorAfterEnds starts a Curator for repository when curatorEvery sessions of the repository ended since the
// last Curator session. It also starts the Curator of the skill repository of the organization of repository when
// curatorEvery sessions of the organization ended since the last Curator session of the skill repository.
func (e *Engine) startCuratorAfterEnds(ctx context.Context, repository string) error {
	e.curatorsMu.Lock()
	defer e.curatorsMu.Unlock()
	ended, err := e.queries.CountSessionsEndedSinceCurator(ctx, repository)
	if err != nil {
		return err
	}
	var start []string
	if ended >= curatorEvery {
		start = append(start, repository)
		if err := e.startCuratorLocked(ctx, repository); err != nil {
			return err
		}
	}
	return e.startSkillsCuratorLocked(ctx, owner(repository), start)
}

// startCurator starts a Curator for repository. While a Curator of repository runs, it makes one more Curator wait
// for the end of the running Curator.
func (e *Engine) startCurator(ctx context.Context, repository string) error {
	e.curatorsMu.Lock()
	defer e.curatorsMu.Unlock()
	return e.startCuratorLocked(ctx, repository)
}

func (e *Engine) checkTellCurator(c caller, input tellCuratorInput) error {
	if empty(input.Text) {
		return refuse("text must not be empty.")
	}
	_, err := e.organizationRepository(c.organization, input.Repository)
	return err
}

// tellCurator saves the request of the Owner and gives it to a Curator of the repository of the input. While a Curator
// of the repository runs, the request waits for the next Curator. The result goes to the Coordinator chat.
func (e *Engine) tellCurator(ctx context.Context, c caller, _ github.Repository, input tellCuratorInput) (string, error) {
	if err := e.checkTellCurator(c, input); err != nil {
		return "", err
	}
	e.curatorsMu.Lock()
	defer e.curatorsMu.Unlock()
	id, err := e.queries.AddCuratorRequest(ctx, store.AddCuratorRequestParams{Repository: input.Repository, Text: input.Text})
	if err != nil {
		return "", err
	}
	if err := e.startCuratorLocked(ctx, input.Repository); err != nil {
		return "", errors.Join(err, e.queries.DeleteCuratorRequest(ctx, id))
	}
	return "Sent the request to the Curator. The result arrives later.", nil
}

// startCuratorLocked is startCurator for a caller that holds curatorsMu.
func (e *Engine) startCuratorLocked(ctx context.Context, repository string) error {
	if _, running := e.curators[repository]; running {
		e.curators[repository] = true
		return nil
	}
	e.curators[repository] = false
	return e.runCurator(ctx, repository)
}

// runCurator adds a Curator session for repository and runs it in the background. It takes the requests of the Owner
// that wait. A request stays in the store until the Coordinator chat gets the result, so a restart of Mobius keeps it. At
// its end, the Curator that waits starts. The caller holds curatorsMu and has set e.curators[repository].
func (e *Engine) runCurator(ctx context.Context, repository string) error {
	if e.ended() {
		delete(e.curators, repository)
		return refuse("Mobius stops, so no Curator starts now.")
	}
	organization, _, _ := strings.Cut(repository, "/")
	a, err := e.newAgent(ctx, Spec{Role: CuratorRole, Organization: organization, Repository: repository})
	if err != nil {
		delete(e.curators, repository)
		return err
	}
	requests, err := e.queries.ListCuratorRequests(ctx, repository)
	if err != nil {
		delete(e.curators, repository)
		return a.Fail(context.WithoutCancel(ctx), err)
	}
	key := curatorKey(a.id)
	started := e.startWorker(key, func(ctx context.Context) {
		defer e.stop(key)
		err := e.curate(ctx, a, requests)
		moved := errors.Is(err, errMoved)
		if err != nil && !moved {
			log.Printf("Curator %d of %s: %v", a.id, repository, err)
		}
		e.curatorsMu.Lock()
		defer e.curatorsMu.Unlock()
		if moved {
			e.curators[repository] = true
		}
		if !e.curators[repository] || ctx.Err() != nil {
			delete(e.curators, repository)
			return
		}
		e.curators[repository] = false
		if err := e.runCurator(ctx, repository); err != nil {
			log.Printf("start the next Curator of %s: %v", repository, err)
		}
	})
	if !started {
		delete(e.curators, repository)
		return errors.Join(refuse("Mobius stops, so no Curator starts now."), a.End(context.WithoutCancel(ctx), "declined"))
	}
	return nil
}

// curate runs the session a of the Curator in a worktree that is detached at the default branch. When requests of the
// Owner are not empty, the Coordinator chat gets the result.
func (e *Engine) curate(ctx context.Context, a *Agent, requests []store.ListCuratorRequestsRow) error {
	repository := a.spec.Repository
	newest, err := e.newestMemoryVersionID(ctx, repository)
	if err != nil {
		return errors.Join(a.Fail(context.WithoutCancel(ctx), err), e.answerRequests(ctx, a, requests, newest, "The Curator failed: "+err.Error()))
	}
	if err := a.waitForSlot(ctx); err != nil {
		if ctx.Err() != nil {
			return nil
		}
		return errors.Join(err, e.answerRequests(ctx, a, requests, newest, "The Curator failed: "+err.Error()))
	}
	a.spec.Dir = runner.CuratorDir(e.config.DataDir, repository, a.id)
	err = e.curateTurn(ctx, a, requests)
	a.closeHarness()
	ended := context.WithoutCancel(ctx)
	err = errors.Join(err, e.removeCopy(ended, repository, a.spec.Dir), os.RemoveAll(curatorScratch(e.config.DataDir, a.id)))
	var endErr error
	var failure string
	switch {
	case ctx.Err() != nil:
		return a.End(ended, "stopped")
	case errors.Is(err, errHung):
		endErr, failure = a.endHung(ended), "The Curator hung: "+err.Error()
	case errors.Is(err, errMoved):
		return errors.Join(errMoved, a.End(ended, "moved"))
	case err != nil:
		endErr, failure = a.Fail(ended, err), "The Curator failed: "+err.Error()
	default:
		endErr = a.End(ended, "done")
	}
	return errors.Join(endErr, e.answerRequests(ended, a, requests, newest, failure))
}

// answerRequests gives the result of the session a of the Curator on requests to the Coordinator chat, and then removes the
// requests from the store. When the delivery fails, the requests stay, so the next Curator or the next run of Mobius
// answers them. A stop of Mobius does not call it, so the next run of Mobius starts a Curator for them.
func (e *Engine) answerRequests(ctx context.Context, a *Agent, requests []store.ListCuratorRequestsRow, newest int64, failure string) error {
	if len(requests) == 0 {
		return nil
	}
	if err := e.deliverCuratorResult(ctx, a, requests, newest, failure); err != nil {
		return err
	}
	return e.queries.DeleteCuratorRequestsUpTo(ctx, store.DeleteCuratorRequestsUpToParams{Repository: a.spec.Repository, ID: requests[len(requests)-1].ID})
}

// deliverCuratorResult gives the result of the session a of the Curator on requests to the Coordinator chat as a Curator
// message. newest is the newest version of the memory file before the session. failure is "" when the session is done.
func (e *Engine) deliverCuratorResult(ctx context.Context, a *Agent, requests []store.ListCuratorRequestsRow, newest int64, failure string) error {
	reasons, err := e.queries.ListCuratorReasonsAfter(ctx, store.ListCuratorReasonsAfterParams{Repository: a.spec.Repository, ID: newest})
	if err != nil {
		return err
	}
	var text strings.Builder
	fmt.Fprintf(&text, "Result of the Curator %d on the requests of the Owner:\n\n", a.id)
	for _, request := range requests {
		fmt.Fprintf(&text, "- %s\n", request.Text)
	}
	if len(reasons) == 0 {
		text.WriteString("\nThe Curator did not change the memory files.\n")
	} else {
		text.WriteString("\nThe Curator changed the memory files. The reasons of the changes:\n\n")
		for _, reason := range reasons {
			fmt.Fprintf(&text, "- %s: %s\n", reason.File, reason.Reason)
		}
	}
	if failure != "" {
		fmt.Fprintf(&text, "\n%s\n", failure)
	}
	if reply := strings.TrimSpace(a.replyText()); reply != "" {
		fmt.Fprintf(&text, "\nReply of the Curator:\n\n%s", reply)
	}
	return e.postChat(ctx, ChatKey{Organization: a.spec.Organization}, curatorAuthor, "", text.String(), nil, nil, nil, false, 0)
}

// curateTurn makes the worktree of the Curator a and runs its turn.
func (e *Engine) curateTurn(ctx context.Context, a *Agent, requests []store.ListCuratorRequestsRow) error {
	repository, err := e.repository(a.spec.Repository)
	if err != nil {
		return err
	}
	if err := e.addCopy(ctx, repository, a.spec.Dir); err != nil {
		return err
	}
	sections, _, err := e.repositorySections(ctx, repository, CuratorRole)
	if err != nil {
		return err
	}
	sizes, err := e.memorySizesSection(repository.FullName)
	if err != nil {
		return err
	}
	since, err := e.lastDoneCuratorStart(ctx, repository.FullName)
	if err != nil {
		return err
	}
	leads, err := e.leadMemories(repository.FullName, since)
	if err != nil {
		return err
	}
	problems, err := e.sessionProblems(ctx, repository.FullName, since)
	if err != nil {
		return err
	}
	versions, err := e.memoryHistory(ctx, repository.FullName)
	if err != nil {
		return err
	}
	skills, err := e.skillsSection(ctx, a, since)
	if err != nil {
		return err
	}
	rejections, err := e.skillRejectionsSection(ctx, a.spec.Organization)
	if err != nil {
		return err
	}
	roles, err := e.curatorRolesSection(a)
	if err != nil {
		return err
	}
	maintenance, err := e.organizationMaintenance(ctx, a.spec.Organization)
	if err != nil && !Refused(err) {
		return err
	}
	if err := a.open(ctx); err != nil {
		return err
	}
	if err := a.Prompt(ctx, curatorPrompt+"\n"+maintenanceSection(a.spec.Repository, maintenance)+requestsSection(requests)+roles+skills+rejections+sections+sizes+versions+problems+leads, nil); err != nil {
		return err
	}
	return a.waitBackground(ctx, backgroundPrompt)
}

// maintenanceSection gives the maintenance Workstream of the Curator as a prompt section.
func maintenanceSection(repository string, workstream issueAt) string {
	if workstream.number == 0 {
		return "# Maintenance Workstream\n\nThe organization has no maintenance Workstream. You have no tool to create task issues.\n\n"
	}
	return fmt.Sprintf("# Maintenance Workstream\n\nThe maintenance Workstream is %s. Create task issues below it.\n\n", eventRef(repository, workstream.repository.FullName, workstream.number))
}

// requestsSection gives the requests of the Owner as a prompt section, or "" for no request.
func requestsSection(requests []store.ListCuratorRequestsRow) string {
	if len(requests) == 0 {
		return ""
	}
	var section strings.Builder
	section.WriteString("# Requests of the Owner\n\n")
	for i, request := range requests {
		fmt.Fprintf(&section, "## Request %d\n\n%s\n\n", i+1, request.Text)
	}
	return section.String()
}

// memoryHistory gives the last versions of the memory files of repository as a prompt section, newest first.
func (e *Engine) memoryHistory(ctx context.Context, repository string) (string, error) {
	versions, err := e.queries.ListRecentMemoryVersions(ctx, repository)
	if err != nil || len(versions) == 0 {
		return "", err
	}
	var section strings.Builder
	section.WriteString("# Last versions of the memory files\n\nThe time, the author, the file and the reason of each version, newest first.\n\n")
	for _, version := range versions {
		fmt.Fprintf(&section, "- %s, %s, %s: %s\n", version.Time, version.Author, version.File, version.Reason)
	}
	section.WriteString("\n")
	return section.String(), nil
}

var notAlphanumeric = regexp.MustCompile(`[^a-zA-Z0-9]`)

// claudeMemoryDir gives the directory of the Claude Code memory of the Lead with the directory leadDir.
func claudeMemoryDir(home, leadDir string) string {
	return filepath.Join(home, ".claude", "projects", notAlphanumeric.ReplaceAllString(leadDir, "-"), "memory")
}

// lastDoneCuratorStart gives the start of the last Curator session of repository that ended "done". With no such
// session, it gives the zero time.
func (e *Engine) lastDoneCuratorStart(ctx context.Context, repository string) (time.Time, error) {
	started, err := e.queries.GetLastDoneCuratorStart(ctx, repository)
	if errors.Is(err, sql.ErrNoRows) {
		return time.Time{}, nil
	}
	if err != nil {
		return time.Time{}, err
	}
	return time.Parse(time.RFC3339Nano, started)
}

// leadMemories gives the .md files of each Lead of repository as prompt sections. A Lead has a section only when one
// of its files changed after since.
func (e *Engine) leadMemories(repository string, since time.Time) (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	leads := filepath.Join(e.config.DataDir, "leads", repository)
	entries, err := os.ReadDir(leads)
	if errors.Is(err, fs.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	var sections strings.Builder
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		dir := filepath.Join(leads, entry.Name())
		var files strings.Builder
		changed := false
		for _, notes := range []string{dir, claudeMemoryDir(home, dir)} {
			text, newer, err := readNotes(notes, since)
			if err != nil {
				return "", err
			}
			changed = changed || newer
			files.WriteString(text)
		}
		if changed && files.Len() > 0 {
			fmt.Fprintf(&sections, "# Notes of the Lead of Workstream %s\n\n%s", entry.Name(), files.String())
		}
	}
	return sections.String(), nil
}

// readNotes gives the .md files of dir as prompt subsections, in the order of their names, and tells if a file was
// modified after since. A missing dir has no file.
func readNotes(dir string, since time.Time) (string, bool, error) {
	entries, err := os.ReadDir(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	var sections strings.Builder
	changed := false
	for _, entry := range entries {
		if entry.IsDir() || filepath.Ext(entry.Name()) != ".md" {
			continue
		}
		path := filepath.Join(dir, entry.Name())
		info, err := entry.Info()
		if err != nil {
			return "", false, err
		}
		changed = changed || info.ModTime().After(since)
		data, err := os.ReadFile(filepath.Clean(path))
		if err != nil {
			return "", false, err
		}
		if text := strings.TrimSpace(string(data)); text != "" {
			fmt.Fprintf(&sections, "## %s\n\n%s\n\n", path, text)
		}
	}
	return sections.String(), changed, nil
}

// memoryByteStatus gives the byte count, the byte limit and the non-negative free bytes or bytes above the limit.
func memoryByteStatus(size, limit int) string {
	if size > limit {
		return fmt.Sprintf("%d of %d bytes, and the file is %d bytes above the limit", size, limit, size-limit)
	}
	return fmt.Sprintf("%d of %d bytes, and %d bytes are free", size, limit, limit-size)
}

// memorySizesSection gives the bytes, the byte limit and the free bytes of each memory file of repository as a prompt
// section.
func (e *Engine) memorySizesSection(repository string) (string, error) {
	e.memoryMu.Lock()
	defer e.memoryMu.Unlock()
	var section strings.Builder
	section.WriteString("# Memory file sizes\n\n")
	for _, file := range memoryFileNames {
		text, err := e.readMemory(repository, file)
		if err != nil {
			return "", err
		}
		fmt.Fprintf(&section, "- %s: %s.\n", file, memoryByteStatus(len(text), maxMemoryBytes(file)))
	}
	section.WriteString("\n")
	return section.String(), nil
}

// editMemory replaces the one occurrence of input.Old in input.File of the repository of c with input.New. An empty
// input.Old adds input.New at the end of the file. It saves input.Reason in the version.
func (e *Engine) editMemory(ctx context.Context, c caller, _ github.Repository, input editMemoryInput) (string, error) {
	if !ValidMemoryFile(input.File) {
		return "", refuse("There is no memory file named %q. Use shared or the name of a role.", input.File)
	}
	if strings.TrimSpace(input.Reason) == "" {
		return "", refuse("The reason is empty. Name the type of change and the evidence.")
	}
	if slices.Contains(c.agent.memoryEdits, input) {
		return "", refuse("Mobius already saved this edit. Do not call edit_memory again for it.")
	}
	e.memoryMu.Lock()
	defer e.memoryMu.Unlock()
	text, err := e.readMemory(c.repository, input.File)
	if err != nil {
		return "", err
	}
	if input.Old == "" {
		if text != "" && !strings.HasSuffix(text, "\n") {
			text += "\n"
		}
		text += input.New
	} else {
		switch count := strings.Count(text, input.Old); count {
		case 0:
			return "", refuse("The old text does not occur in the memory file %s.", input.File)
		case 1:
		default:
			return "", refuse("The old text occurs %d times in the memory file %s. Make it longer, so that it occurs one time.", count, input.File)
		}
		text = strings.Replace(text, input.Old, input.New, 1)
	}
	if _, err := e.saveMemory(ctx, c.repository, input.File, "curator", input.Reason, text); err != nil {
		return "", err
	}
	c.agent.memoryEdits = append(c.agent.memoryEdits, input)
	return fmt.Sprintf("Saved the memory file %s. It has %d of %d lines and %s.", input.File, countLines(text), maxMemoryLines, memoryByteStatus(len(text), maxMemoryBytes(input.File))), nil
}

// curatorRolesSection writes the role files for each role of memoryRoleFiles to a directory below scratch/
// and gives the prompt section for them.
func (e *Engine) curatorRolesSection(a *Agent) (string, error) {
	rolesDir := filepath.Join(curatorScratch(e.config.DataDir, a.id), "roles")
	if err := os.MkdirAll(rolesDir, 0o750); err != nil {
		return "", err
	}
	var section strings.Builder
	section.WriteString("# Mobius roles\n\n")
	for _, role := range memoryRoleFiles {
		callerRole := role
		if role == "lead" {
			callerRole = LeadRole
		}
		c := caller{role: callerRole, skills: true, maintenance: issueAt{number: 1}}
		tools := e.tools(c)
		if slices.Contains(backgroundRoles, c.role) {
			tools = append(tools, toolDef{
				Name:        "background_state",
				Description: "Tell Mobius if a background task of this session still runs. Call it with running before you end a turn while a task still runs, and call it when Mobius asks. Mobius continues to wait while you give the state running.",
			})
		}
		slices.SortFunc(tools, func(t1, t2 toolDef) int {
			return strings.Compare(t1.Name, t2.Name)
		})
		names := make([]string, len(tools))
		for i, t := range tools {
			names[i] = t.Name
		}
		path := filepath.Join(rolesDir, role+".md")
		fmt.Fprintf(&section, "- %s: %s\n", path, strings.Join(names, ", "))

		var content strings.Builder
		content.WriteString(rolePrompts[role])
		if !strings.HasSuffix(content.String(), "\n") {
			content.WriteString("\n")
		}
		content.WriteString("\n# Tools\n\n")
		for _, t := range tools {
			fmt.Fprintf(&content, "- `%s`: %s\n", t.Name, t.Description)
		}
		if err := os.WriteFile(path, []byte(content.String()), 0o600); err != nil {
			return "", err
		}
	}
	section.WriteString("\n")
	return section.String(), nil
}

var rolePrompts = map[string]string{
	"lead":        leadPrompt,
	"implementer": implementerPrompt,
	"reviewer":    reviewerPrompt,
	"judge":       judgePrompt,
	"researcher":  researcherPrompt,
	"diagnoser":   diagnoserPrompt,
	"curator":     curatorPrompt,
}

type reportGapInput struct {
	Text string `json:"text"`
}

func (e *Engine) reportGap(ctx context.Context, c caller, _ github.Repository, input reportGapInput) (string, error) {
	if empty(input.Text) {
		return "", refuse("text must not be empty.")
	}
	if slices.Contains(c.agent.reportedGaps, input.Text) {
		return "", refuse("Mobius already posted this gap report. Do not call report_gap again for it.")
	}
	message := fmt.Sprintf("Gap of Mobius from the Curator %d of %s:\n\n%s", c.session, c.repository, input.Text)
	if err := e.postChat(ctx, ChatKey{Organization: c.organization}, curatorAuthor, "", message, nil, nil, nil, false, 0); err != nil {
		return "", err
	}
	c.agent.reportedGaps = append(c.agent.reportedGaps, input.Text)
	return "Posted the gap report in the Coordinator chat.", nil
}
