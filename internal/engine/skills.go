package engine

import (
	"fmt"
	"slices"
	"strings"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"gopkg.in/yaml.v3"
)

// recordedSkillHarnesses are the Harnesses for which the Bun server program adds a skill_uses row.
var recordedSkillHarnesses = []config.Harness{config.ClaudeCode, config.Devin, config.DSH, config.Antigravity, config.Codex}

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

// rolesText gives the roles of the skill for a person.
func (s skillInfo) rolesText() string {
	if s.allRoles {
		return "all roles"
	}
	return strings.Join(s.roles, ", ")
}
