package engine

import (
	"context"
	_ "embed"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	gh "github.com/google/go-github/v93/github"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

//go:embed prompts/triager.md
var triagerPrompt string

// startTriage sets the triage state of the open issue, which has no Workstream, when a trusted user created the issue at
// or after since. The Bun server program starts the first turn of the Triager. The first poll of a repository, with no
// issues row in the cursors, starts no Triager. It adds the reaction of an agent to the comments, because the first
// turn reads them. It gives true when it set the triage state.
func (e *Engine) startTriage(ctx context.Context, repository github.Repository, issue *gh.Issue, comments []*gh.IssueComment, since time.Time, firstPoll bool) (bool, error) {
	if issue.IsPullRequest() || hasLabel(issue, bucketLabel) || issue.GetState() != "open" || firstPoll ||
		issue.GetCreatedAt().Before(since) || !e.trustedUser(issue.GetUser().GetLogin()) {
		return false, nil
	}
	number := int64(issue.GetNumber())
	_, workstream, err := e.commentWorkstream(ctx, repository, issue)
	if err != nil || workstream != 0 {
		return false, err
	}
	changed, err := e.setTriage(ctx, repository, number, true)
	if err != nil || !changed {
		return false, err
	}
	replies, _, err := e.replies(ctx, repository, number, comments)
	if err != nil {
		return false, err
	}
	return true, acknowledge(ctx, repository, replies)
}

// retriage starts the Triager of the open issue with the triage state and no Workstream again after the comments of
// events, and adds the reaction of an agent that gets them. The Triager reads the comments of the issue.
func (e *Engine) retriage(ctx context.Context, repository github.Repository, issue *gh.Issue, events []*gh.IssueComment) error {
	if err := acknowledge(ctx, repository, events); err != nil {
		return err
	}
	return e.restartTriager(ctx, repository, int64(issue.GetNumber()))
}

// restartTriager starts the Triager of the issue number again in the Bun server program.
func (e *Engine) restartTriager(ctx context.Context, repository github.Repository, number int64) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/triagers/restart", map[string]any{"repository": repository.FullName, "number": number}, nil)
}

// addTriagerTurn keeps a turn of the issue number, which the Bun server program starts at a later poll.
func (e *Engine) addTriagerTurn(ctx context.Context, repository github.Repository, number int64) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/triagers/add-turn", map[string]any{"repository": repository.FullName, "number": number}, nil)
}

// startHeldTriagers asks the Bun server program to start the turns of repository that did not end and do not run.
func (e *Engine) startHeldTriagers(ctx context.Context, repository github.Repository) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/triagers/start-held", map[string]any{"repository": repository.FullName}, nil)
}

// triaging tells if the issue is open, is no bucket, and has the triage state and no Workstream in issues.
func (e *Engine) triaging(ctx context.Context, repository github.Repository, issue *gh.Issue) (bool, error) {
	if issue == nil {
		return false, nil
	}
	labels := make([]string, 0, len(issue.Labels))
	for _, label := range issue.Labels {
		labels = append(labels, label.GetName())
	}
	var answer struct {
		Triaging bool `json:"triaging"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/triagers/triaging", map[string]any{
		"repository": repository.FullName, "number": issue.GetNumber(), "state": issue.GetState(), "labels": labels,
	}, &answer)
	return answer.Triaging, err
}

// RegisterTriager gives the Go roles the session row of a Triager that the Bun server program added, so that the routes
// of the session find it. It adds the scratch directory of the session, and gives its path and the settings of the
// session. The end of the session removes the session again.
func (e *Engine) RegisterTriager(session int64, spec OpenRequest, binding config.RoleBinding, level string) (string, SessionSettings, error) {
	scratch := filepath.Join(e.config.DataDir, "scratch", strconv.FormatInt(session, 10))
	if err := os.MkdirAll(scratch, 0o750); err != nil {
		return "", SessionSettings{}, err
	}
	e.addLiveAgent(&Agent{engine: e, id: session, spec: spec, dir: scratch, scratch: scratch, binding: binding, level: level, bunRuns: true})
	return scratch, e.bunSettings(ResearcherRole, "question"), nil
}

// PrepareTriager reads the issue number and its comments, and gives the prompt of a turn of the Triager. It tells with
// true that the triage ended, so the turn needs no prompt. When the issue is open, keeps mobius:triage and has no
// Workstream, the last text of the turn goes to the issue as a comment with FinishTriager.
func (e *Engine) PrepareTriager(ctx context.Context, repositoryName string, number int64) (bool, string, error) {
	repository, err := e.repository(repositoryName)
	if err != nil {
		return false, "", err
	}
	issue, err := issueOf(ctx, repository, number)
	if err != nil {
		return false, "", err
	}
	if e.trustedUser(issue.GetUser().GetLogin()) {
		err = e.queries.SetTriageIssueText(ctx, store.SetTriageIssueTextParams{Title: issue.GetTitle(), Body: issue.GetBody(), Repository: repository.FullName, Number: number})
		if err != nil {
			return false, "", err
		}
	}
	issueText, err := e.queries.GetIssueText(ctx, store.GetIssueTextParams{Repository: repository.FullName, Number: number})
	if err != nil {
		return false, "", err
	}
	var workstreams string
	if found, err := e.workstreamRepository(ctx, repository.Owner()); err != nil {
		workstreams = fmt.Sprintf("# Open Workstreams\n\nThe tools that use a Workstream refuse: %s\n", err)
	} else if workstreams, err = e.openWorkstreams(ctx, []github.Repository{found}); err != nil {
		return false, "", err
	}
	comments, err := repository.Comments(ctx, number)
	if err != nil {
		return false, "", err
	}
	if err := e.launchTriagerComments(ctx, repository, comments); err != nil {
		return false, "", err
	}
	if comments, err = e.trustedComments(ctx, repository, comments); err != nil {
		return false, "", err
	}
	over, err := e.closeEndedTriage(ctx, repository, number)
	if err != nil || over {
		return over, "", err
	}
	prompt := fmt.Sprintf("%s\n%s%s\n# Issue\n\n%s#%d %s\n\n%s", triagerPrompt, serverSection(), workstreams, repository.FullName, number, issueText.Title, issueText.Body)
	if len(comments) > 0 {
		prompt += "\n\n# Comments\n"
		for _, comment := range comments {
			prompt += entry(comment.GetUser().GetLogin(), comment.GetCreatedAt().Time, "", comment.GetBody())
		}
	}
	return false, prompt, nil
}

// FinishTriager gives the text of the last reply of a turn of the Triager to the issue number as a comment, when the
// issue is open, keeps mobius:triage and has no Workstream, and its triage did not end.
func (e *Engine) FinishTriager(ctx context.Context, repositoryName string, number int64, text string) error {
	repository, err := e.repository(repositoryName)
	if err != nil {
		return err
	}
	issue, err := repository.Issue(ctx, number)
	if err != nil {
		return err
	}
	triaging, err := e.triaging(ctx, repository, issue)
	if err != nil || !triaging {
		return err
	}
	over, err := e.closeEndedTriage(ctx, repository, number)
	if err != nil || over || empty(text) {
		return err
	}
	_, workstream, err := e.commentWorkstream(ctx, repository, issue)
	if err != nil || workstream != 0 {
		return err
	}
	if text, err = e.withMark(ctx, caller{role: TriagerRole, repository: repository.FullName, issue: number}, repository.FullName, text); err != nil {
		return err
	}
	return e.postComment(ctx, repository, number, text)
}

// trustedComments gives the comments of trusted authors and of the Mobius App.
func (e *Engine) trustedComments(ctx context.Context, repository github.Repository, comments []*gh.IssueComment) ([]*gh.IssueComment, error) {
	logins := make([]string, 0, len(comments))
	for _, comment := range comments {
		logins = append(logins, comment.GetUser().GetLogin())
	}
	trusted, err := e.trustedAuthors(ctx, repository.AppSlug, logins)
	if err != nil {
		return nil, err
	}
	return slices.DeleteFunc(slices.Clone(comments), func(comment *gh.IssueComment) bool {
		return !trusted(comment.GetUser().GetLogin())
	}), nil
}

// closeEndedTriage closes the issue number as completed when its triage ended and nobody reopened the issue after the
// end, and tells if it did. A close that failed at the end stays open until this step runs.
func (e *Engine) closeEndedTriage(ctx context.Context, repository github.Repository, number int64) (bool, error) {
	endedAt, err := e.queries.GetIssueTriageEndedAt(ctx, store.GetIssueTriageEndedAtParams{Repository: repository.FullName, Number: number})
	if err != nil || !endedAt.Valid {
		return false, err
	}
	ended, err := time.Parse(time.RFC3339Nano, endedAt.String)
	if err != nil {
		return false, err
	}
	events, err := repository.IssueEvents(ctx, number)
	if err != nil {
		return false, err
	}
	if slices.ContainsFunc(events, func(event *gh.IssueEvent) bool {
		return event.GetEvent() == "reopened" && event.GetCreatedAt().After(ended)
	}) {
		return false, nil
	}
	_, err = repository.CloseIssue(ctx, number, "completed")
	return err == nil, err
}

// organizationRepositories gives the repositories of the organization.
func (e *Engine) organizationRepositories(organization string) []github.Repository {
	return slices.DeleteFunc(e.github.Repositories(), func(repository github.Repository) bool { return repository.Owner() != organization })
}

// openWorkstreams gives the prompt section of the open Workstreams of the repositories, from the local copy.
func (e *Engine) openWorkstreams(ctx context.Context, repositories []github.Repository) (string, error) {
	copied, err := e.queries.ListCopiedWorkstreams(ctx)
	if err != nil {
		return "", err
	}
	var text strings.Builder
	text.WriteString("# Open Workstreams\n")
	for _, repository := range repositories {
		for _, workstream := range copied {
			if workstream.Repository == repository.FullName {
				fmt.Fprintf(&text, "\n#%d %s (%s)\n\n%s\n", workstream.Number, workstream.Title, repository.FullName, workstream.Body)
			}
		}
	}
	return text.String(), nil
}

// appLogin gives the login of the bot of the Mobius App appSlug.
func appLogin(appSlug string) string {
	return appSlug + "[bot]"
}
