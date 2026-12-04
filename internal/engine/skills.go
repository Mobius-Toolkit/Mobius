package engine

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/runner"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
	"gopkg.in/yaml.v3"
)

// copySkills writes the skills of the default branch of the skill repository of the organization of a into the skill
// folder of the Harness in the directory of a. A skill that is only on another branch never reaches the session.
func (a *Agent) copySkills(ctx context.Context) error {
	e := a.engine
	folder := a.binding.Harness.SkillDirectory()
	_, err := os.Stat(filepath.Join(a.spec.Dir, ".git"))
	worktree := err == nil
	if !worktree {
		if err := os.RemoveAll(filepath.Join(a.spec.Dir, folder)); err != nil {
			return err
		}
		_, err := a.exportSkills(ctx, folder, false)
		return err
	}
	earlier, err := runner.Excluded(ctx, e.config.DataDir, a.spec.Dir)
	if err != nil {
		return err
	}
	for _, pattern := range earlier {
		earlierFolder := strings.Trim(pattern, "/")
		tracked, err := runner.Tracked(ctx, e.config.DataDir, a.spec.Dir, earlierFolder)
		if err != nil {
			return err
		}
		if tracked {
			err = runner.CleanUntracked(ctx, e.config.DataDir, a.spec.Dir, earlierFolder)
		} else {
			err = os.RemoveAll(filepath.Join(a.spec.Dir, earlierFolder))
		}
		if err != nil {
			return err
		}
	}
	excluded, err := a.exportSkills(ctx, folder, true)
	if err != nil {
		return err
	}
	return runner.ExcludeFromStatus(ctx, e.config.DataDir, a.spec.Dir, excluded)
}

// exportSkills copies the skills into folder and gives the exclude pattern of each copied skill. In a worktree, it
// skips a skill whose folder exists.
func (a *Agent) exportSkills(ctx context.Context, folder string, worktree bool) ([]string, error) {
	e := a.engine
	repository, ok := e.github.SkillRepository(a.spec.Organization)
	if !ok {
		return nil, nil
	}
	if err := e.fetchRepository(ctx, repository); err != nil {
		log.Printf("fetch of %s for the session %d failed, use the last fetch: %v", repository.FullName, a.id, err)
	}
	e.gitMu.Lock()
	defer e.gitMu.Unlock()
	general, err := runner.SkillNames(ctx, e.config.DataDir, repository.FullName, repository.DefaultBranch, "")
	if err != nil {
		log.Printf("the skill repository %s has no skills for the session %d: %v", repository.FullName, a.id, err)
		return nil, nil
	}
	var own []string
	repositoryFolder := ""
	if _, name, found := strings.Cut(a.spec.Repository, "/"); found {
		repositoryFolder = path.Join("repos", name)
		own, err = runner.SkillNames(ctx, e.config.DataDir, repository.FullName, repository.DefaultBranch, repositoryFolder)
		if err != nil {
			return nil, err
		}
	}
	var excluded []string
	for _, group := range []struct {
		folder string
		names  []string
	}{{"", slices.DeleteFunc(general, func(name string) bool { return slices.Contains(own, name) })}, {repositoryFolder, own}} {
		var copied []string
		for _, name := range group.names {
			text, _, err := runner.Show(ctx, e.config.DataDir, repository.FullName, repository.DefaultBranch, path.Join(group.folder, name, "SKILL.md"))
			if err != nil {
				return excluded, err
			}
			if !parseSkill(text).goesTo(a.roleName()) {
				continue
			}
			_, err = os.Stat(filepath.Join(a.spec.Dir, folder, name))
			if worktree && !errors.Is(err, fs.ErrNotExist) {
				continue
			}
			copied = append(copied, name)
			excluded = append(excluded, "/"+path.Join(folder, name)+"/")
		}
		if len(copied) == 0 {
			continue
		}
		err := runner.Export(ctx, e.config.DataDir, repository.FullName, repository.DefaultBranch, group.folder, filepath.Join(a.spec.Dir, folder), copied...)
		if err != nil {
			return excluded, err
		}
		a.addSessionSkills(ctx, copied)
	}
	return excluded, nil
}

// addSessionSkills adds a session_skills row for each name and keeps the names for the source of a skill use.
func (a *Agent) addSessionSkills(ctx context.Context, names []string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	spec := a.spec
	for _, name := range names {
		a.copiedSkills = append(a.copiedSkills, name)
		err := a.engine.queries.AddSessionSkill(ctx, store.AddSessionSkillParams{
			Session:      a.id,
			Organization: spec.Organization,
			Repository:   spec.Repository,
			Role:         spec.Role,
			Harness:      string(a.binding.Harness),
			Skill:        name,
			CopiedAt:     now(),
		})
		if err != nil {
			log.Printf("add the skill %s of the session %d: %v", name, a.id, err)
		}
	}
}

// recordedSkillHarnesses are the Harnesses for which recordSkillUse adds a skill_uses row.
var recordedSkillHarnesses = []config.Harness{config.ClaudeCode, config.Devin, config.DSH, config.Antigravity, config.Codex}

// recordSkillUse adds a skill_uses row for the first update of a tool call that uses a skill: the skill tool, a read of
// a SKILL.md in the skill folder of the session, or a shell command that names such a file. The caller holds a.mu.
func (a *Agent) recordSkillUse(ctx context.Context, notification map[string]any, kind string) {
	update := notification["update"]
	var skill string
	switch a.binding.Harness {
	case config.ClaudeCode:
		if kind != "tool_call" && kind != "tool_call_update" {
			return
		}
		switch stringField(update, "_meta", "claudeCode", "toolName") {
		case "Skill":
			skill = stringField(update, "rawInput", "skill")
		case "Read":
			skill = a.readSkill(stringField(update, "rawInput", "file_path"))
		case "Bash":
			skill = a.commandSkill(stringField(update, "rawInput", "command"))
		default:
			return
		}
	case config.Devin:
		if kind != "tool_call" {
			return
		}
		switch stringField(update, "_meta", "cognition.ai/inferenceToolName") {
		case "skill":
			skill = stringField(update, "rawInput", "skill")
		case "read":
			skill = a.readSkill(stringField(update, "rawInput", "file_path"))
		case "exec":
			skill = a.commandSkill(stringField(update, "rawInput", "command"))
		default:
			return
		}
	case config.DSH:
		if kind != "tool_call" {
			return
		}
		switch stringField(update, "title") {
		case "skill":
			skill = stringField(update, "rawInput", "name")
		case "read":
			skill = a.readSkill(stringField(update, "rawInput", "file_path"))
		case "bash":
			skill = a.commandSkill(stringField(update, "rawInput", "command"))
		default:
			return
		}
	case config.Codex:
		if kind != "tool_call" {
			return
		}
		// codex-acp reports a command that only reads one file as kind "read" with the file in locations, and gives the
		// command of any other shell call in rawInput.
		switch stringField(update, "kind") {
		case "read":
			if locations, _ := field(update, "locations").([]any); len(locations) == 1 {
				skill = a.readSkill(stringField(locations[0], "path"))
			}
		case "execute":
			skill = a.commandSkill(stringField(update, "rawInput", "command"))
		default:
			return
		}
	case config.Antigravity:
		if kind != "tool_call" || stringField(update, "title") != "Running view_file" {
			return
		}
		skill = a.viewedSkill(cmp.Or(stringField(update, "rawInput", "AbsolutePath"), stringField(update, "rawInput", "absolute_path")))
	default:
		return
	}
	call := stringField(update, "toolCallId")
	if skill == "" || a.skillCalls[call] {
		return
	}
	source := "harness"
	if slices.Contains(a.copiedSkills, skill) {
		source = "mobius"
	}
	spec := a.spec
	err := a.engine.queries.AddSkillUse(ctx, store.AddSkillUseParams{
		Session:      a.id,
		Organization: spec.Organization,
		Repository:   spec.Repository,
		Role:         spec.Role,
		Harness:      string(a.binding.Harness),
		Skill:        skill,
		Source:       source,
		UsedAt:       now(),
	})
	if err != nil {
		log.Printf("add the skill use %s of the session %d: %v", skill, a.id, err)
		return
	}
	if a.skillCalls == nil {
		a.skillCalls = map[string]bool{}
	}
	a.skillCalls[call] = true
}

// readSkill gives the name of the skill whose SKILL.md is the file of a file-read tool, or an empty text for another
// file. A relative path is in the directory of the session.
func (a *Agent) readSkill(file string) string {
	if file == "" {
		return ""
	}
	if !filepath.IsAbs(file) {
		file = filepath.Join(a.spec.Dir, file)
	}
	return a.viewedSkill(file)
}

// commandSkill gives the name of the first skill whose SKILL.md a shell command names, or an empty text. The path is
// either below the skill folder of the session directory, or it starts with the skill folder as a relative path. The
// command is not parsed further.
func (a *Agent) commandSkill(command string) string {
	folder := a.binding.Harness.SkillDirectory() + "/"
	absolute := filepath.Join(a.spec.Dir, a.binding.Harness.SkillDirectory()) + string(filepath.Separator)
	for offset := 0; offset < len(command); {
		index := strings.Index(command[offset:], "SKILL.md")
		if index < 0 {
			return ""
		}
		end := offset + index
		offset = end + len("SKILL.md")
		if end == 0 || command[end-1] != '/' {
			continue
		}
		nameStart := strings.LastIndexByte(command[:end-1], '/') + 1
		if nameStart >= end-1 {
			continue
		}
		name := command[nameStart : end-1]
		if !pathEnd(command, offset) || !plainSkillName(name) {
			continue
		}
		before := command[:nameStart]
		if strings.HasSuffix(before, absolute) {
			return name
		}
		start := nameStart - len(folder)
		if start < 0 || !strings.HasSuffix(before, folder) {
			continue
		}
		if start >= 2 && command[start-2:start] == "./" {
			start -= 2
		}
		if pathStart(command, start) {
			return name
		}
	}
	return ""
}

// plainSkillName tells whether name is a plain skill folder name. A glob, a brace list, a shell variable and a quoted
// part are no name, so a command that reads many skill files gives no row for such a text.
func plainSkillName(name string) bool {
	if name == "" {
		return false
	}
	for _, r := range name {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9':
		case r == '-', r == '_', r == '.':
		default:
			return false
		}
	}
	return true
}

// pathEnd tells whether command[index] ends a path, so a path with more text after SKILL.md, for example
// SKILL.md.bak, is no skill file.
func pathEnd(command string, index int) bool {
	if index >= len(command) {
		return true
	}
	switch command[index] {
	case ' ', '\t', '\n', '"', '\'', '`', ')', ']', '}', ',', ';', '|', '&', '<', '>':
		return true
	}
	return false
}

// pathStart tells whether command[index] starts a word. A relative skill path must start a word, so a file below
// another directory, for example ~/.agents/skills/x/SKILL.md, is no skill file of the session.
func pathStart(command string, index int) bool {
	if index == 0 {
		return true
	}
	switch command[index-1] {
	case ' ', '\t', '\n', '"', '\'', '`', '=', '(', '[', '{', ';', '|', '&', '<', '>', ',':
		return true
	}
	return false
}

// viewedSkill gives the name of the skill whose SKILL.md in the skill folder of the session directory is the file, or an
// empty text for another file.
func (a *Agent) viewedSkill(file string) string {
	folder := filepath.Join(a.spec.Dir, a.binding.Harness.SkillDirectory()) + string(filepath.Separator)
	rest, found := strings.CutPrefix(filepath.Clean(file), folder)
	if !found {
		return ""
	}
	name, base, found := strings.Cut(rest, string(filepath.Separator))
	if !found || base != "SKILL.md" {
		return ""
	}
	return name
}

// roleName gives the name of the Role of a in the config.
func (a *Agent) roleName() string {
	index := slices.IndexFunc(groups, func(g group) bool { return g.role == a.spec.Role })
	return groups[index].name
}

// skillInfo is what Mobius reads from the frontmatter of the text of a SKILL.md. A skill with no valid metadata.roles
// goes to each Role, and problems tell why.
type skillInfo struct {
	description string
	allRoles    bool
	roles       []string
	problems    []string
}

// parseSkill reads the description and metadata.roles of the frontmatter of the text of a SKILL.md. metadata.roles is a
// comma-separated string or a list of strings. A value that is not valid does not remove the description.
func parseSkill(text string) skillInfo {
	info := skillInfo{allRoles: true}
	rest, found := strings.CutPrefix(text, "---\n")
	frontmatter, _, closed := strings.Cut(rest, "\n---")
	if !found || !closed {
		info.problems = append(info.problems, "the file has no frontmatter")
		return info
	}
	var parsed struct {
		Description any `yaml:"description"`
		Metadata    struct {
			Roles yaml.Node `yaml:"roles"`
		} `yaml:"metadata"`
	}
	if err := yaml.Unmarshal([]byte(frontmatter), &parsed); err != nil {
		info.problems = append(info.problems, "the frontmatter cannot be read: "+strings.Join(strings.Fields(err.Error()), " "))
		return info
	}
	info.description, _ = parsed.Description.(string)
	if parsed.Metadata.Roles.IsZero() {
		return info
	}
	names, ok := roleNames(&parsed.Metadata.Roles)
	if !ok {
		info.problems = append(info.problems, "metadata.roles is not a string or a list of strings")
		return info
	}
	for _, name := range names {
		if name = strings.TrimSpace(name); name != "" {
			info.roles = append(info.roles, name)
		}
	}
	if len(info.roles) == 0 {
		info.problems = append(info.problems, "metadata.roles has no role name")
		return info
	}
	info.allRoles = false
	for _, name := range info.roles {
		if !slices.ContainsFunc(groups, func(g group) bool { return g.name == name }) {
			info.problems = append(info.problems, fmt.Sprintf("the role %q in metadata.roles is not a role name", name))
		}
	}
	return info
}

// roleNames gives the names in the node of metadata.roles, and false when the node is not a string or a list of strings.
func roleNames(node *yaml.Node) ([]string, bool) {
	var value any
	if err := node.Decode(&value); err != nil {
		return nil, false
	}
	switch value := value.(type) {
	case string:
		return strings.Split(value, ","), true
	case []any:
		names := make([]string, 0, len(value))
		for _, item := range value {
			name, ok := item.(string)
			if !ok {
				return nil, false
			}
			names = append(names, name)
		}
		return names, true
	}
	return nil, false
}

// goesTo tells whether the skill goes to the Role with the config name role.
func (s skillInfo) goesTo(role string) bool {
	return s.allRoles || slices.Contains(s.roles, role)
}

// rolesText gives the roles of the skill for a person.
func (s skillInfo) rolesText() string {
	if s.allRoles {
		return "all roles"
	}
	return strings.Join(s.roles, ", ")
}
