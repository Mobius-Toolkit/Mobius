package engine

import (
	"context"
	"log"
	"net/http"
	"path"
	"slices"
	"strings"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/runner"
)

const maxSkillUsageDays = 90

type skillUsageInput struct {
	Days int `json:"days"`
}

// SkillFolderInfo is a skill folder of a skill repository with what Mobius reads from the frontmatter of its SKILL.md.
type SkillFolderInfo struct {
	Folder      string   `json:"folder"`
	Description string   `json:"description"`
	Roles       string   `json:"roles"`
	Problems    []string `json:"problems"`
}

// SkillRepositoryRead is the skill folders of the default branch of the skill repository of an organization, in the order
// of their names. Found is false when the organization has no skill repository.
type SkillRepositoryRead struct {
	Found   bool              `json:"found"`
	Folders []SkillFolderInfo `json:"folders"`
}

// skillUsage is the usage of the skills of one skill repository in a period, as the Bun server program gives it.
type skillUsage struct {
	Found   bool   `json:"found"`
	Text    string `json:"text"`
	Folders []struct {
		Folder   string   `json:"folder"`
		Problems []string `json:"problems"`
	} `json:"folders"`
	Roles []skillRoleUsage `json:"roles"`
}

type skillRoleUsage struct {
	Skill   string `json:"skill"`
	Harness string `json:"harness"`
	Role    string `json:"role"`
	Source  string `json:"source"`
	Had     int    `json:"had"`
	Used    int    `json:"used"`
}

func (e *Engine) readSkillUsageTool(c caller) toolDef {
	return toolOf(c, noRepository, "read_skill_usage",
		"Give the full list of the skills of the skill repository of the organization with their usage in a period: for each skill, its folder, description and roles, and for each Harness and role the sessions that got the skill (Had), the sessions that used it (Used), the uses and the last use. A skill with no copy and no use is also in the list. A separate part gives the skills of the source harness, which Mobius did not copy.",
		map[string]any{
			"days": map[string]any{"type": "integer", "minimum": 1, "maximum": maxSkillUsageDays, "description": "The length of the period in days. The period ends now."},
		},
		e.readSkillUsage)
}

func (e *Engine) readSkillUsage(ctx context.Context, c caller, _ github.Repository, input skillUsageInput) (string, error) {
	if input.Days < 1 || input.Days > maxSkillUsageDays {
		return "", refuse("days must be from 1 to %d.", maxSkillUsageDays)
	}
	to := e.timeNow().UTC()
	usage, err := e.readSkillUsageSums(ctx, c.organization, to.AddDate(0, 0, -input.Days), to)
	if err != nil {
		return "", err
	}
	if !usage.Found {
		return "The organization has no skill repository.", nil
	}
	return usage.Text, nil
}

// readSkillUsageSums reads the skills of the skill repository of organization and their usage from from, and before to.
func (e *Engine) readSkillUsageSums(ctx context.Context, organization string, from, to time.Time) (skillUsage, error) {
	var unrecorded []string
	for _, h := range config.Harnesses {
		if !slices.Contains(recordedSkillHarnesses, h) {
			unrecorded = append(unrecorded, string(h))
		}
	}
	request := map[string]any{
		"organization": organization,
		"from":         from.UTC().Format(time.RFC3339Nano),
		"to":           to.UTC().Format(time.RFC3339Nano),
		"unrecorded":   append([]string{}, unrecorded...),
	}
	var usage skillUsage
	err := e.bunCall(ctx, http.MethodPost, "/internal/skills/usage", request, &usage)
	return usage, err
}

// moveOldSkillUses asks the Bun server program to move the rows of old_skill_uses into skill_uses.
func (e *Engine) moveOldSkillUses(ctx context.Context) {
	if err := e.bunCall(ctx, http.MethodPost, "/internal/skills/move-old-uses", map[string]any{}, nil); err != nil {
		log.Printf("move the old skill uses: %v", err)
	}
}

// ReadSkillRepository fetches the skill repository of organization and gives the skill folders of its default branch
// for the Bun server program.
func (e *Engine) ReadSkillRepository(ctx context.Context, organization string) (SkillRepositoryRead, error) {
	read := SkillRepositoryRead{Folders: []SkillFolderInfo{}}
	repository, ok := e.github.SkillRepository(organization)
	if !ok {
		return read, nil
	}
	if err := e.fetchRepository(ctx, repository); err != nil {
		log.Printf("fetch of %s for the skill usage failed, use the last fetch: %v", repository.FullName, err)
	}
	folders, texts, err := e.skillTexts(ctx, repository)
	if err != nil {
		return SkillRepositoryRead{}, err
	}
	read.Found = true
	for i, folder := range folders {
		skill := parseSkill(texts[i])
		read.Folders = append(read.Folders, SkillFolderInfo{
			Folder:      folder,
			Description: strings.Join(strings.Fields(skill.description), " "),
			Roles:       skill.rolesText(),
			Problems:    append([]string{}, skill.problems...),
		})
	}
	return read, nil
}

// SkillNamesEver fetches the skill repository of organization and gives the names that it ever had, and none when the
// organization has no skill repository.
func (e *Engine) SkillNamesEver(ctx context.Context, organization string) ([]string, error) {
	repository, ok := e.github.SkillRepository(organization)
	if !ok {
		return []string{}, nil
	}
	if err := e.fetchRepository(ctx, repository); err != nil {
		log.Printf("fetch of %s for the old skill uses failed, use the last fetch: %v", repository.FullName, err)
	}
	if err := e.gitMu.LockContext(ctx); err != nil {
		return nil, err
	}
	defer e.gitMu.Unlock()
	names, err := runner.SkillNamesEver(ctx, e.config.DataDir, repository.FullName, repository.DefaultBranch)
	if names == nil {
		names = []string{}
	}
	return names, err
}

// skillTexts gives the skill folders of the default branch of repository, and the text of the SKILL.md of each.
func (e *Engine) skillTexts(ctx context.Context, repository github.Repository) ([]string, []string, error) {
	if err := e.gitMu.LockContext(ctx); err != nil {
		return nil, nil, err
	}
	defer e.gitMu.Unlock()
	folders, err := runner.SkillFolders(ctx, e.config.DataDir, repository.FullName, repository.DefaultBranch)
	if err != nil {
		return nil, nil, err
	}
	texts := make([]string, 0, len(folders))
	for _, folder := range folders {
		text, _, err := runner.Show(ctx, e.config.DataDir, repository.FullName, repository.DefaultBranch, path.Join(folder, "SKILL.md"))
		if err != nil {
			return nil, nil, err
		}
		texts = append(texts, text)
	}
	return folders, texts, nil
}
