package engine

import (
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
	_, err := os.Stat(filepath.Join(a.dir, ".git"))
	worktree := err == nil
	if !worktree {
		if err := os.RemoveAll(filepath.Join(a.dir, folder)); err != nil {
			return err
		}
		_, err := a.exportSkills(ctx, folder, false)
		return err
	}
	earlier, err := runner.Excluded(ctx, e.config.DataDir, a.dir)
	if err != nil {
		return err
	}
	for _, pattern := range earlier {
		earlierFolder := strings.Trim(pattern, "/")
		tracked, err := runner.Tracked(ctx, e.config.DataDir, a.dir, earlierFolder)
		if err != nil {
			return err
		}
		if tracked {
			err = runner.CleanUntracked(ctx, e.config.DataDir, a.dir, earlierFolder)
		} else {
			err = os.RemoveAll(filepath.Join(a.dir, earlierFolder))
		}
		if err != nil {
			return err
		}
	}
	excluded, err := a.exportSkills(ctx, folder, true)
	if err != nil {
		return err
	}
	return runner.ExcludeFromStatus(ctx, e.config.DataDir, a.dir, excluded)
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
	if err := e.gitMu.LockContext(ctx); err != nil {
		return nil, err
	}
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
			_, err = os.Stat(filepath.Join(a.dir, folder, name))
			if worktree && !errors.Is(err, fs.ErrNotExist) {
				continue
			}
			copied = append(copied, name)
			excluded = append(excluded, "/"+path.Join(folder, name)+"/")
		}
		if len(copied) == 0 {
			continue
		}
		err := runner.Export(ctx, e.config.DataDir, repository.FullName, repository.DefaultBranch, group.folder, filepath.Join(a.dir, folder), copied...)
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
	for _, name := range names {
		a.copiedSkills = append(a.copiedSkills, name)
		err := a.engine.queries.AddSessionSkill(ctx, store.AddSessionSkillParams{
			Session:      a.id,
			Organization: a.spec.Organization,
			Repository:   a.spec.Repository,
			Role:         a.spec.Role,
			Harness:      string(a.binding.Harness),
			Skill:        name,
			CopiedAt:     now(),
		})
		if err != nil {
			log.Printf("add the skill %s of the session %d: %v", name, a.id, err)
		}
	}
}

// recordedSkillHarnesses are the Harnesses for which the Bun server program adds a skill_uses row.
var recordedSkillHarnesses = []config.Harness{config.ClaudeCode, config.Devin, config.DSH, config.Antigravity, config.Codex}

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
