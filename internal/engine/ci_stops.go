package engine

import (
	"context"
	"maps"
	"slices"
	"strings"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// ciStop gives the task issue numbers of the open hard breaks of repository that have an issue, also an issue that is
// not below the Workstream yet. While it has some, Mobius starts no task in repository except these issues. An open
// hard break with no issue and an open diagnosis also starts the stop: the map then holds the number 0, which is no
// issue.
func (e *Engine) ciStop(ctx context.Context, repository string) (map[int64]bool, error) {
	breaks, err := e.queries.ListOpenHardCIBreaks(ctx, repository)
	if err != nil {
		return nil, err
	}
	stop := map[int64]bool{}
	for _, ciBreak := range breaks {
		if ciBreak.Issue != 0 {
			stop[ciBreak.Issue] = true
		}
	}
	diagnosing, err := e.queries.HasDiagnosingHardCIBreak(ctx, repository)
	if err != nil {
		return nil, err
	}
	if diagnosing {
		stop[0] = true
	}
	return stop, nil
}

// CIStops gives the open hard breaks that have a task issue, in the order of the repositories and then of the break
// ids. Each one stops the dispatch of its repository.
func (e *Engine) CIStops(ctx context.Context) ([]store.CiBreak, error) {
	return e.queries.ListAllOpenHardCIBreaks(ctx)
}

// publishCIStops tells the listeners that the stop changed, when result is the result of a hard break.
func (e *Engine) publishCIStops(result string) {
	if result == "hard" {
		e.publish(Change{CIStops: true})
	}
}

// ciStopRefusal gives the refusal for a start of a task of issue number while the stop of repository is on, or nil.
func (e *Engine) ciStopRefusal(ctx context.Context, repository github.Repository, number int64) error {
	stop, err := e.ciStop(ctx, repository.FullName)
	if err != nil || len(stop) == 0 || stop[number] {
		return err
	}
	var links []string
	for _, issue := range slices.Sorted(maps.Keys(stop)) {
		if issue != 0 {
			links = append(links, issueLink(repository.FullName, issue))
		}
	}
	if len(links) == 0 {
		return refuse("Mobius started no task: the CI of %s has a hard break. Mobius makes its task issue.", repository.DefaultBranch)
	}
	return refuse("Mobius started no task: the CI of %s has a hard break. Fix it first in %s.", repository.DefaultBranch, strings.Join(links, ", "))
}
