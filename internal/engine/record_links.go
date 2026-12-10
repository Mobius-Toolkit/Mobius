package engine

import (
	"context"
	"fmt"
	"log"
	"strings"
	"unicode/utf8"

	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

const recurringNameLimit = 60

// recurringName gives the name of a recurring task: the first line of its text, cut to recurringNameLimit characters
// with "…" at the end when it is longer.
func recurringName(text string) string {
	line, _, _ := strings.Cut(strings.TrimSpace(text), "\n")
	line = strings.TrimSpace(line)
	if utf8.RuneCountInString(line) <= recurringNameLimit {
		return line
	}
	return string([]rune(line)[:recurringNameLimit]) + "…"
}

// taskName gives "#N title" for a task issue, a Project or a Workstream in the Workstream repository workstreamRepository,
// and "owner/name#N title" for an issue of another repository.
func taskName(workstreamRepository, repository string, number int64, title string) string {
	return strings.TrimSpace(fmt.Sprintf("%s %s", eventRef(workstreamRepository, repository, number), title))
}

// pullName gives "PR #N title" for a pull request, as taskName gives the name of a task.
func pullName(workstreamRepository, repository string, number int64, title string) string {
	return strings.TrimSpace(fmt.Sprintf("PR %s %s", eventRef(workstreamRepository, repository, number), title))
}

// eventName gives `#N "title"` for a task issue, a Project or a Workstream in the Workstream repository
// workstreamRepository, as the first line of a Lead event names it, and the link of that name.
func eventName(workstreamRepository, repository string, number int64, title string, link func(name, repository string, number int64) ChatLink) (string, ChatLink) {
	name := fmt.Sprintf("%s \"%s\"", eventRef(workstreamRepository, repository, number), title)
	return name, link(name, repository, number)
}

// taskEventName gives the name of the task issue of task in the first line of a Lead event, and its link.
func taskEventName(task store.Task, title string) (string, ChatLink) {
	return eventName(task.WorkstreamRepository, task.Repository, task.Issue, title, taskLink)
}

// pullEventName gives the name of the pull request number of task in the first line of a Lead event, and its link. Its
// title is the title of the task issue.
func pullEventName(task store.Task, number int64, title string) (string, ChatLink) {
	name := pullName(task.WorkstreamRepository, task.Repository, number, title)
	return name, pullLink(name, task.Repository, number)
}

// stopLinks gives the links of the names of the task issue of task and of its pull request that text has. title is the
// title of the task issue.
func stopLinks(task store.Task, title, text string) []ChatLink {
	var links []ChatLink
	issueName, issueLink := taskEventName(task, title)
	if strings.Contains(text, issueName) {
		links = append(links, issueLink)
	}
	if task.PullRequest.Valid {
		prName, prLink := pullEventName(task, task.PullRequest.Int64, title)
		if strings.Contains(text, prName) {
			links = append(links, prLink)
		}
	}
	return links
}

// recordTitle gives the title of the issue number of repository in the local copy, or an empty title when the copy has
// none. The action of the Record has succeeded, so a failed read only goes to the log.
func (e *Engine) recordTitle(ctx context.Context, repository string, number int64) string {
	title, err := e.projectTitle(ctx, repository, number)
	if err != nil {
		log.Printf("read the title of %s#%d for a record: %v", repository, number, err)
	}
	return title
}

// itemObject gives the name and the links of the object of item: its pull request, else its issue. The name and the
// links are empty when item has neither. The title of a pull request is the title of its task issue in the local copy,
// because Mobius opens the pull request with that title and keeps no other copy of it.
func (e *Engine) itemObject(ctx context.Context, item store.InboxItem) (string, []ChatLink) {
	title := e.recordTitle(ctx, item.Repository, item.Issue)
	switch {
	case item.PullRequest != 0:
		name := pullName(item.WorkstreamRepository, item.Repository, item.PullRequest, title)
		return name, []ChatLink{pullLink(name, item.Repository, item.PullRequest)}
	case item.Issue == 0:
		return "", nil
	}
	name := taskName(item.WorkstreamRepository, item.Repository, item.Issue, title)
	if item.Repository == item.WorkstreamRepository && item.Issue == item.Workstream {
		return name, []ChatLink{workstreamLink(name, item.Repository, item.Issue)}
	}
	return name, []ChatLink{taskLink(name, item.Repository, item.Issue)}
}

// workstreamRecord gives the Record for the Lead chat of the Workstream number of repository. format has one %s for the
// name of the Workstream, "#N title", and the link of the name.
func workstreamRecord(format, repository string, number int64, title string) Record {
	name := taskName(repository, repository, number, title)
	return recordIn(fmt.Sprintf(format, name), leadChat(repository, number)).withLinks(workstreamLink(name, repository, number))
}

// mcpServerRecord gives the Record "You <verb> the MCP server <name>." for the Coordinator chat of organization.
func mcpServerRecord(verb, name, organization string) Record {
	return recordIn(fmt.Sprintf("You %s the MCP server %s.", verb, name), ChatKey{Organization: organization}).withLinks(mcpServerLink(name))
}

func taskLink(name, repository string, number int64) ChatLink {
	return ChatLink{Text: name, Kind: linkTask, Repository: repository, Number: number}
}

func pullLink(name, repository string, number int64) ChatLink {
	return ChatLink{Text: name, Kind: linkPullRequest, Repository: repository, Number: number}
}

func workstreamLink(name, repository string, number int64) ChatLink {
	return ChatLink{Text: name, Kind: linkWorkstream, Repository: repository, Number: number}
}

func recurringLink(name string, id int64) ChatLink {
	return ChatLink{Text: name, Kind: linkRecurring, Number: id}
}

func mcpServerLink(name string) ChatLink {
	return ChatLink{Text: name, Kind: linkMCPServer, Name: name}
}

func roleLink(text, role string) ChatLink {
	return ChatLink{Text: text, Kind: linkRole, Name: role}
}

func checkupLink(text string) ChatLink {
	return ChatLink{Text: text, Kind: linkCheckup}
}
