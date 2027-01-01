package engine

import (
	"context"
	"log"
	"net/http"
	"reflect"
	"slices"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/github"
)

// skillNamePattern is the pattern of the name of a skill folder.
const skillNamePattern = "^[a-z0-9][a-z0-9-]*$"

type skillFile struct {
	Path    string `json:"path"`
	Content string `json:"content"`
}

type proposeSkillInput struct {
	Name       string      `json:"name"`
	Reason     string      `json:"reason"`
	Repository string      `json:"repository"`
	Files      []skillFile `json:"files"`
}

type rejectSkillProposalInput struct {
	Name   string `json:"name"`
	Reason string `json:"reason"`
}

type skillToolAnswer struct {
	Text    string `json:"text"`
	Refused string `json:"refused"`
}

func (a skillToolAnswer) result() (string, error) {
	if a.Refused != "" {
		return "", refusal(a.Refused)
	}
	return a.Text, nil
}

// sendChangelog asks the Bun server program to give the Coordinator chat of each organization the changelog of the
// release. The poll calls it only after a read of the repositories of all Apps.
func (e *Engine) sendChangelog(ctx context.Context) {
	if err := e.bunCall(ctx, http.MethodPost, "/internal/changelog/send", map[string]any{"release": Release}, nil); err != nil {
		log.Printf("changelog: %v", err)
	}
}

// reviewSkills asks the Bun server program to add the weekly skill review to the Skills Workstream of each
// organization of repositories.
func (e *Engine) reviewSkills(ctx context.Context, repositories []github.Repository) {
	names := make([]string, len(repositories))
	for i, repository := range repositories {
		names[i] = repository.FullName
	}
	request := map[string]any{
		"repositories": names,
		"now":          e.timeNow().UTC().Format(time.RFC3339Nano),
		"unrecorded":   unrecordedSkillHarnesses(),
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/skills/review", request, nil); err != nil {
		log.Printf("review the skills: %v", err)
	}
}

// unrecordedSkillHarnesses gives the Harnesses for which Mobius records no skill use.
func unrecordedSkillHarnesses() []string {
	unrecorded := []string{}
	for _, h := range config.Harnesses {
		if !slices.Contains(recordedSkillHarnesses, h) {
			unrecorded = append(unrecorded, string(h))
		}
	}
	return unrecorded
}

func (e *Engine) proposeSkillTool(c caller) toolDef {
	propose := toolOf(c, noRepository, "propose_skill",
		"Propose a new skill or a change of a skill for the skill repository of the organization. Call it after you wrote a script or a command that later sessions can use again. To change a skill, read its copy in the skill folder of your working directory, change the copy, and send the full folder: a file that you do not send goes away. Mobius sends the proposal to the Lead of the Workstream \"Skills\". The tool writes nothing to GitHub. A change reaches the agents only after the Owner approves its pull request. Before you propose a new skill, read the name and the description of each skill in your skill folder. When one has the same purpose, send a change of that skill with its name.",
		map[string]any{
			"name":       map[string]any{"type": "string", "pattern": skillNamePattern, "description": "The name of the skill folder. It has lowercase letters, digits and hyphens."},
			"reason":     map[string]any{"type": "string", "minLength": 1, "description": "What the skill does, and why later sessions need it."},
			"repository": map[string]any{"type": "string", "description": "Optional. The full name of the repository (owner/name) in the organization. Give it when the skill is only for the code of that repository. Else leave it out."},
			"files": map[string]any{
				"type":        "array",
				"minItems":    1,
				"description": "The full new content of the skill folder. It must have SKILL.md.",
				"items": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"path":    map[string]any{"type": "string", "minLength": 1, "description": "The path of the file, relative to the skill folder."},
						"content": map[string]any{"type": "string", "description": "The full content of the file."},
					},
					"required":             []string{"path", "content"},
					"additionalProperties": false,
				},
			},
		},
		e.proposeSkill)
	propose.Optional = []string{"repository"}
	return propose
}

func (e *Engine) rejectSkillProposalTool(c caller) toolDef {
	return toolOf(c, noRepository, "reject_skill_proposal",
		"Store that you reject a skill proposal, with the reason for the people. The Curator of the organization reads the rejection in its next session, so it does not send the same purpose again. Call it for each proposal that you reject. Only the Lead of the Workstream \"Skills\" can call it. The tool writes nothing to GitHub.",
		map[string]any{
			"name":   map[string]any{"type": "string", "pattern": skillNamePattern, "description": "The name of the skill folder of the proposal."},
			"reason": map[string]any{"type": "string", "minLength": 1, "description": "The reason for the people. The Curator reads it in its next session."},
		},
		e.rejectSkillProposal)
}

// proposeSkill asks the Bun server program to send the proposal to the Lead of the Workstream "Skills". A background
// session that sent the same proposal before gets a refusal.
func (e *Engine) proposeSkill(ctx context.Context, c caller, _ github.Repository, input proposeSkillInput) (string, error) {
	repeated := slices.Contains(backgroundRoles, c.role) && slices.ContainsFunc(c.agent.skillProposals, func(sent proposeSkillInput) bool { return reflect.DeepEqual(sent, input) })
	var answer skillToolAnswer
	err := e.bunCall(ctx, http.MethodPost, "/internal/skills/propose", map[string]any{
		"session":      c.session,
		"role":         c.role,
		"organization": c.organization,
		"repository":   c.repository,
		"issue":        c.issue,
		"repeated":     repeated,
		"proposal":     input,
	}, &answer)
	if err != nil {
		return "", err
	}
	text, err := answer.result()
	if err != nil {
		return "", err
	}
	c.agent.skillProposals = append(c.agent.skillProposals, input)
	return text, nil
}

func (e *Engine) rejectSkillProposal(ctx context.Context, c caller, _ github.Repository, input rejectSkillProposalInput) (string, error) {
	var answer skillToolAnswer
	err := e.bunCall(ctx, http.MethodPost, "/internal/skills/reject", map[string]any{
		"lead":         c.role == LeadRole,
		"organization": c.organization,
		"repository":   c.repository,
		"workstream":   c.workstream,
		"name":         input.Name,
		"reason":       input.Reason,
	}, &answer)
	if err != nil {
		return "", err
	}
	return answer.result()
}

// skillRejectionsSection gives the stored rejections of the skills of organization as a prompt section, or "" when the
// organization has none.
func (e *Engine) skillRejectionsSection(ctx context.Context, organization string) (string, error) {
	var answer struct {
		Section string `json:"section"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/skills/rejections", map[string]any{"organization": organization}, &answer); err != nil {
		return "", err
	}
	return answer.Section, nil
}
