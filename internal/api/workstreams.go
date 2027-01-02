package api

import (
	"context"
	"net/http"
	"time"

	"github.com/gork-labs/gork/pkg/api"

	"github.com/Mobius-Toolkit/Mobius/internal/engine"
)

// ListWorkstreamsRequest is the request of ListWorkstreams.
type ListWorkstreamsRequest struct{}

// Workstream is an open Workstream of a managed repository.
type Workstream struct {
	// Repository is the repository of the Workstream issue, as "owner/name"
	Repository string `gork:"repository"`
	// Number is the number of the Workstream issue
	Number int64 `gork:"number"`
	// Title is the title of the Workstream issue
	Title string `gork:"title"`
	// Brief is the body of the Workstream issue: the goal, the scope and the limits of the Workstream
	Brief string `gork:"brief"`
	// Autopilot is the Autopilot level: mobius:autopilot is the start part, and mobius:auto-merge is the merge part
	Autopilot string `gork:"autopilot" validate:"oneof=off start merge start_and_merge"`
	// Evergreen is true when the Workstream is evergreen
	Evergreen bool `gork:"evergreen"`
	// AllTasksClosed is true when the Workstream issue has sub-issues and each one is closed
	AllTasksClosed bool `gork:"allTasksClosed"`
	// ReportedFinished is true when the Workstream issue has no sub-issue and its Lead reported it as finished
	ReportedFinished bool `gork:"reportedFinished"`
	// ReadyToMerge is true when the pull request of at least one task of the Workstream waits for the Owner to merge it
	ReadyToMerge bool `gork:"readyToMerge"`
	// OpenTodos is the number of open deployment todos of the Workstream
	OpenTodos int64 `gork:"openTodos"`
}

// ListWorkstreamsResponse is the response of ListWorkstreams.
type ListWorkstreamsResponse struct {
	Body Envelope[[]Workstream]
}

// ListWorkstreams returns the open Workstreams from the local copy of GitHub, by repository and the newest first.
// The copy can be one poll interval old.
func (h *handlers) ListWorkstreams(ctx context.Context, _ ListWorkstreamsRequest) (*ListWorkstreamsResponse, error) {
	rows, err := h.queries.ListCopiedWorkstreams(ctx)
	if err != nil {
		return nil, err
	}
	closingRows, err := h.engine.ClosingWorkstreams(ctx)
	if err != nil {
		return nil, err
	}
	closing := map[engine.ClosingWorkstream]bool{}
	for _, row := range closingRows {
		closing[row] = true
	}
	workstreams := make([]Workstream, 0, len(rows))
	for _, row := range rows {
		if closing[engine.ClosingWorkstream{Repository: row.Repository, Number: row.Number}] {
			continue
		}
		workstreams = append(workstreams, Workstream{
			Repository:       row.Repository,
			Number:           row.Number,
			Title:            row.Title,
			Brief:            row.Body,
			Autopilot:        engine.AutopilotLevel(row.Autopilot, row.AutoMerge),
			Evergreen:        row.Evergreen,
			AllTasksClosed:   row.AllTasksClosed,
			ReportedFinished: row.ReportedFinished,
			ReadyToMerge:     row.ReadyToMerge,
			OpenTodos:        row.OpenTodos,
		})
	}
	return &ListWorkstreamsResponse{Body: Envelope[[]Workstream]{Data: workstreams}}, nil
}

// ListWaitingWorkstreamsRequest is the request of ListWaitingWorkstreams.
type ListWaitingWorkstreamsRequest struct{}

// WaitingWorkstream is an open Workstream that has no GitHub issue yet.
type WaitingWorkstream struct {
	// ID is the key of the row in Mobius. A client uses it only as the key of a list row.
	ID int64 `gork:"id"`
	// Repository is the repository where Mobius creates the Workstream issue, as "owner/name"
	Repository string `gork:"repository"`
	// Title is the title of the new Workstream issue
	Title string `gork:"title"`
	// Evergreen is true when the Workstream is evergreen
	Evergreen bool `gork:"evergreen"`
}

// ListWaitingWorkstreamsResponse is the response of ListWaitingWorkstreams.
type ListWaitingWorkstreamsResponse struct {
	Body Envelope[[]WaitingWorkstream]
}

// ListWaitingWorkstreams returns the open Workstreams that wait for the send of their create to GitHub, the newest
// first. Such a Workstream has no number until the send writes it.
func (h *handlers) ListWaitingWorkstreams(ctx context.Context, _ ListWaitingWorkstreamsRequest) (*ListWaitingWorkstreamsResponse, error) {
	rows, err := h.queries.ListWaitingWorkstreams(ctx)
	if err != nil {
		return nil, err
	}
	waiting := make([]WaitingWorkstream, 0, len(rows))
	for _, row := range rows {
		waiting = append(waiting, WaitingWorkstream{ID: row.ID, Repository: row.Repository, Title: row.Title, Evergreen: row.Evergreen})
	}
	return &ListWaitingWorkstreamsResponse{Body: Envelope[[]WaitingWorkstream]{Data: waiting}}, nil
}

// SetAutopilotRequest is the request of SetAutopilot.
type SetAutopilotRequest struct {
	Path struct {
		// Owner is the owner of the repository
		Owner string `gork:"owner"`
		// Name is the name of the repository
		Name string `gork:"name"`
		// Number is the number of the Workstream issue
		Number int64 `gork:"number"`
	}
	Body struct {
		// Level is the new Autopilot level
		Level string `gork:"level" validate:"required,oneof=off start merge start_and_merge"`
	}
}

// SetAutopilot sets the Autopilot level of the Workstream. Mobius changes the level and acts at once, and writes
// mobius:autopilot and mobius:auto-merge to the issue with the App token. It returns 409 when the issue is not an open
// Workstream.
func (h *handlers) SetAutopilot(ctx context.Context, req SetAutopilotRequest) (engine.Record, error) {
	record, err := h.engine.SetAutopilot(ctx, req.Path.Owner+"/"+req.Path.Name, req.Path.Number, req.Body.Level)
	if engine.Refused(err) {
		return engine.Record{}, api.NewHTTPError(http.StatusConflict, err.Error())
	}
	return record, err
}

// SetEvergreenRequest is the request of SetEvergreen.
type SetEvergreenRequest struct {
	Path struct {
		// Owner is the owner of the repository
		Owner string `gork:"owner"`
		// Name is the name of the repository
		Name string `gork:"name"`
		// Number is the number of the Workstream issue
		Number int64 `gork:"number"`
	}
	Body struct {
		// On makes the Workstream evergreen when true, and not evergreen when false
		On bool `gork:"on"`
	}
}

// SetEvergreen makes the Workstream evergreen or not evergreen. It returns 409 when the issue is not an open Workstream,
// and for the Maintenance Workstream and the Skills Workstream.
func (h *handlers) SetEvergreen(ctx context.Context, req SetEvergreenRequest) (engine.Record, error) {
	record, err := h.engine.SetEvergreen(ctx, req.Path.Owner+"/"+req.Path.Name, req.Path.Number, req.Body.On)
	if engine.Refused(err) {
		return engine.Record{}, api.NewHTTPError(http.StatusConflict, err.Error())
	}
	return record, err
}

// CompleteWorkstreamRequest is the request of CompleteWorkstream.
type CompleteWorkstreamRequest struct {
	Path struct {
		// Owner is the owner of the repository
		Owner string `gork:"owner"`
		// Name is the name of the repository
		Name string `gork:"name"`
		// Number is the number of the Workstream issue
		Number int64 `gork:"number"`
	}
}

// CompleteWorkstream closes the Workstream issue as completed. Then Mobius ends the work of the Workstream, closes the
// open pull requests of its tasks, and closes the open issues below it. It returns 409 when the issue is not an open
// Workstream, when the Workstream has an open task, when it has no task and its Lead did not report it as finished,
// or when it has an open deployment todo.
func (h *handlers) CompleteWorkstream(ctx context.Context, req CompleteWorkstreamRequest) (engine.Record, error) {
	record, err := h.engine.CompleteWorkstream(ctx, req.Path.Owner+"/"+req.Path.Name, req.Path.Number)
	if engine.Refused(err) {
		return engine.Record{}, api.NewHTTPError(http.StatusConflict, err.Error())
	}
	return record, err
}

// ClosureItem is an issue or a pull request that the close of a Workstream as "won't do" closes.
type ClosureItem struct {
	// Kind is issue or pullRequest
	Kind string `gork:"kind" validate:"oneof=issue pullRequest"`
	// Repository is the full name of the repository of the issue or the pull request
	Repository string `gork:"repository"`
	// Number is the number of the issue or the pull request
	Number int64 `gork:"number"`
	// Title is the title of the issue or the pull request
	Title string `gork:"title"`
	// URL is the web address of the issue or the pull request on GitHub
	URL string `gork:"url"`
}

// WorkstreamClosureRequest is the request of WorkstreamClosure.
type WorkstreamClosureRequest struct {
	Path struct {
		// Owner is the owner of the repository
		Owner string `gork:"owner"`
		// Name is the name of the repository
		Name string `gork:"name"`
		// Number is the number of the Workstream issue
		Number int64 `gork:"number"`
	}
}

// WorkstreamClosureResponse is the response of WorkstreamClosure.
type WorkstreamClosureResponse struct {
	Body Envelope[[]ClosureItem]
}

// WorkstreamClosure returns the items that CloseWorkstream closes, in the order of the close: the open pull requests of
// the tasks, the open task issues, and the Workstream issue. It reads the state from GitHub. It returns 409 when the
// issue is not an open Workstream.
func (h *handlers) WorkstreamClosure(ctx context.Context, req WorkstreamClosureRequest) (*WorkstreamClosureResponse, error) {
	items, err := h.engine.WorkstreamClosure(ctx, req.Path.Owner+"/"+req.Path.Name, req.Path.Number)
	if engine.Refused(err) {
		return nil, api.NewHTTPError(http.StatusConflict, err.Error())
	}
	if err != nil {
		return nil, err
	}
	data := make([]ClosureItem, 0, len(items))
	for _, item := range items {
		kind := "issue"
		if item.PullRequest {
			kind = "pullRequest"
		}
		data = append(data, ClosureItem{Kind: kind, Repository: item.Repository, Number: item.Number, Title: item.Title, URL: item.URL})
	}
	return &WorkstreamClosureResponse{Body: Envelope[[]ClosureItem]{Data: data}}, nil
}

// CloseWorkstreamRequest is the request of CloseWorkstream.
type CloseWorkstreamRequest struct {
	Path struct {
		// Owner is the owner of the repository
		Owner string `gork:"owner"`
		// Name is the name of the repository
		Name string `gork:"name"`
		// Number is the number of the Workstream issue
		Number int64 `gork:"number"`
	}
}

// CloseWorkstream closes the Workstream as "won't do", also when it has open issues. For each item of
// WorkstreamClosure, Mobius adds a comment and closes the item. It closes the Workstream issue last. It returns
// 409 when the issue is not an open Workstream.
func (h *handlers) CloseWorkstream(ctx context.Context, req CloseWorkstreamRequest) (engine.Record, error) {
	record, err := h.engine.CloseWorkstreamWontDo(ctx, req.Path.Owner+"/"+req.Path.Name, req.Path.Number)
	if engine.Refused(err) {
		return engine.Record{}, api.NewHTTPError(http.StatusConflict, err.Error())
	}
	return record, err
}

// WorkstreamDetailsRequest is the request of GetWorkstreamDetails.
type WorkstreamDetailsRequest struct {
	Path struct {
		// Owner is the owner of the repository
		Owner string `gork:"owner"`
		// Name is the name of the repository
		Name string `gork:"name"`
		// Number is the number of the Workstream issue
		Number int64 `gork:"number"`
	}
}

// WorkstreamDetails is the details of a Workstream.
type WorkstreamDetails struct {
	// CreatedAt is the creation time of the Workstream issue
	CreatedAt time.Time `gork:"createdAt"`
	// CompletedTasks is the number of closed tasks, with each close reason
	CompletedTasks int64 `gork:"completedTasks"`
	// OpenTasks is the number of open tasks
	OpenTasks int64 `gork:"openTasks"`
	// Evergreen is true when the Workstream is evergreen
	Evergreen bool `gork:"evergreen"`
	// Maintenance is true when the Workstream issue has mobius:maintenance
	Maintenance bool `gork:"maintenance"`
	// Skills is true when the Workstream issue has mobius:skills
	Skills bool `gork:"skills"`
	// Lead is the binding of the next Lead session of the Workstream
	Lead NextSetting `gork:"lead"`
	// Operator is the binding of the next Operator session of the Workstream
	Operator NextSetting `gork:"operator"`
	// Implementer is the binding of the next Implementer session of a task with no setting of its own
	Implementer NextSetting `gork:"implementer"`
	// McpServers are the ids of the MCP servers that the Owner selected for the Workstream, in name order of the servers
	McpServers []int64 `gork:"mcpServers"`
}

// WorkstreamDetailsResponse is the response of GetWorkstreamDetails.
type WorkstreamDetailsResponse struct {
	Body Envelope[WorkstreamDetails]
}

// GetWorkstreamDetails returns the creation time and the task counts of an open Workstream. It reads the local copy. A
// task is an issue in the sub-issue tree of the Workstream, at each depth. It returns 409 when the issue is not an
// open Workstream.
func (h *handlers) GetWorkstreamDetails(ctx context.Context, req WorkstreamDetailsRequest) (*WorkstreamDetailsResponse, error) {
	details, err := h.engine.WorkstreamDetails(ctx, req.Path.Owner+"/"+req.Path.Name, req.Path.Number)
	if engine.Refused(err) {
		return nil, api.NewHTTPError(http.StatusConflict, err.Error())
	}
	if err != nil {
		return nil, err
	}
	return &WorkstreamDetailsResponse{Body: Envelope[WorkstreamDetails]{Data: WorkstreamDetails{
		CreatedAt:      details.CreatedAt,
		CompletedTasks: details.CompletedTasks,
		OpenTasks:      details.OpenTasks,
		Evergreen:      details.Evergreen,
		Maintenance:    details.Maintenance,
		Skills:         details.Skills,
		Lead:           nextSetting(details.Lead),
		Operator:       nextSetting(details.Operator),
		Implementer:    nextSetting(details.Implementer),
		McpServers:     details.McpServers,
	}}}, nil
}
