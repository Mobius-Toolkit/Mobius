// Package api holds the HTTP API of Mobius.
package api

import (
	"net/http"
	"strings"

	"github.com/gork-labs/gork/pkg/adapters/stdlib"
	"github.com/gork-labs/gork/pkg/api"

	"github.com/Mobius-Toolkit/Mobius/internal/auth"
	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
	"github.com/Mobius-Toolkit/Mobius/internal/voice"
)

// maxMessageBody is the size of 4 images of 5 MB, and 1 MB for the text and the multipart headers.
const maxMessageBody = 4*5*1024*1024 + 1024*1024

// Routes registers the API routes below /api/ on mux.
// Each route but POST /api/login and GET /api/mcp-oauth/client needs the cookie of a device login.
func Routes(mux *http.ServeMux, queries *store.Queries, a *auth.Auth, gh *github.GitHub, e *engine.Engine, recordings *voice.Recordings) *stdlib.Router {
	h := &handlers{queries: queries, auth: a, github: gh, engine: e, recordings: recordings}
	routes := http.NewServeMux()
	r := stdlib.NewRouter(routes)
	r.Post("/api/login", h.Login, api.WithTags("devices"), api.WithErrorResponses(http.StatusUnauthorized))
	r.Get("/api/devices", h.ListDevices, loggedIn("devices")...)
	r.Delete("/api/devices/{id}", h.Logout, loggedIn("devices")...)
	r.Get("/api/health", GetHealth, loggedIn("health")...)
	r.Get("/api/workstreams", h.ListWorkstreams, loggedIn("workstreams")...)
	r.Get("/api/workstreams/waiting", h.ListWaitingWorkstreams, loggedIn("workstreams")...)
	ownerActionNoBody(e, r.Put, "/api/workstreams/{owner}/{name}/{number}/autopilot", h.SetAutopilot, append(loggedIn("workstreams"), api.WithErrorResponses(http.StatusConflict))...)
	ownerActionNoBody(e, r.Put, "/api/workstreams/{owner}/{name}/{number}/evergreen", h.SetEvergreen, append(loggedIn("workstreams"), api.WithErrorResponses(http.StatusConflict))...)
	ownerActionNoBody(e, r.Post, "/api/workstreams/{owner}/{name}/{number}/complete", h.CompleteWorkstream, append(loggedIn("workstreams"), api.WithErrorResponses(http.StatusConflict))...)
	r.Get("/api/workstreams/{owner}/{name}/{number}/details", h.GetWorkstreamDetails, append(loggedIn("workstreams"), api.WithErrorResponses(http.StatusConflict))...)
	r.Get("/api/workstreams/{owner}/{name}/{number}/closure", h.WorkstreamClosure, append(loggedIn("workstreams"), api.WithErrorResponses(http.StatusConflict))...)
	ownerActionNoBody(e, r.Post, "/api/workstreams/{owner}/{name}/{number}/close", h.CloseWorkstream, append(loggedIn("workstreams"), api.WithErrorResponses(http.StatusConflict))...)
	ownerActionNoBody(e, r.Put, "/api/workstreams/{owner}/{name}/{number}/lead", h.SetWorkstreamLead, append(loggedIn("workstreams"), api.WithErrorResponses(http.StatusConflict, http.StatusUnprocessableEntity))...)
	ownerActionNoBody(e, r.Delete, "/api/workstreams/{owner}/{name}/{number}/lead", h.ClearWorkstreamLead, append(loggedIn("workstreams"), api.WithErrorResponses(http.StatusConflict))...)
	ownerActionNoBody(e, r.Put, "/api/workstreams/{owner}/{name}/{number}/operator", h.SetWorkstreamOperator, append(loggedIn("workstreams"), api.WithErrorResponses(http.StatusConflict, http.StatusUnprocessableEntity))...)
	ownerActionNoBody(e, r.Delete, "/api/workstreams/{owner}/{name}/{number}/operator", h.ClearWorkstreamOperator, append(loggedIn("workstreams"), api.WithErrorResponses(http.StatusConflict))...)
	ownerActionNoBody(e, r.Put, "/api/workstreams/{owner}/{name}/{number}/implementer", h.SetWorkstreamImplementer, append(loggedIn("workstreams"), api.WithErrorResponses(http.StatusConflict, http.StatusUnprocessableEntity))...)
	ownerActionNoBody(e, r.Delete, "/api/workstreams/{owner}/{name}/{number}/implementer", h.ClearWorkstreamImplementer, append(loggedIn("workstreams"), api.WithErrorResponses(http.StatusConflict))...)
	r.Get("/api/workstreams/{owner}/{name}/{number}/recurring-tasks", h.ListRecurringTasks, loggedIn("workstreams")...)
	ownerAction(e, r.Put, "/api/workstreams/{owner}/{name}/{number}/recurring-tasks/{id}/paused", h.SetRecurringTaskPaused, append(loggedIn("workstreams"), api.WithErrorResponses(http.StatusNotFound))...)
	ownerAction(e, r.Post, "/api/workstreams/{owner}/{name}/{number}/recurring-tasks/{id}/runs", h.RunRecurringTask, append(loggedIn("workstreams"), api.WithErrorResponses(http.StatusNotFound, http.StatusConflict))...)
	ownerActionNoBody(e, r.Delete, "/api/workstreams/{owner}/{name}/{number}/recurring-tasks/{id}", h.DeleteRecurringTask, append(loggedIn("workstreams"), api.WithErrorResponses(http.StatusNotFound))...)
	r.Get("/api/repositories/{owner}/{name}/memory", h.ListMemoryFiles, append(loggedIn("memory"), api.WithErrorResponses(http.StatusNotFound))...)
	r.Get("/api/repositories/{owner}/{name}/memory/{file}", h.ListMemoryVersions, append(loggedIn("memory"), api.WithErrorResponses(http.StatusNotFound))...)
	ownerActionNoBody(e, r.Put, "/api/repositories/{owner}/{name}/memory/{file}", h.SaveMemory, append(loggedIn("memory"), api.WithErrorResponses(http.StatusNotFound, http.StatusConflict, http.StatusUnprocessableEntity))...)
	ownerActionNoBody(e, r.Post, "/api/repositories/{owner}/{name}/memory/{file}/{id}/revert", h.RevertMemory, append(loggedIn("memory"), api.WithErrorResponses(http.StatusNotFound, http.StatusConflict))...)
	r.Get("/api/events", h.StreamEvents, loggedIn("events")...)
	r.Get("/api/workstreams/{owner}/{name}/{number}/agents", h.ListAgents, loggedIn("agents")...)
	r.Get("/api/agents", h.ListActiveAgents, loggedIn("agents")...)
	r.Get("/api/agents/{id}/transcript", h.GetTranscript, loggedIn("agents")...)
	r.Get("/api/agents/{id}/transcript/events", h.StreamTranscript, loggedIn("agents")...)
	ownerActionNoBody(e, r.Post, "/api/agents/{id}/start-check", h.StartCheck, append(loggedIn("agents"), api.WithErrorResponses(http.StatusConflict))...)
	r.Get("/api/workstreams/{owner}/{name}/{number}/tasks", h.ListTasks, append(loggedIn("tasks"), api.WithErrorResponses(http.StatusNotFound))...)
	r.Get("/api/workstreams/{owner}/{name}/{number}/tasks/{taskOwner}/{taskName}/{issue}", h.GetTask, append(loggedIn("tasks"), api.WithErrorResponses(http.StatusNotFound))...)
	r.Get("/api/needs-human", h.ListNeedsHuman, loggedIn("tasks")...)
	r.Get("/api/tasks", h.ListBoardTasks, loggedIn("tasks")...)
	ownerActionNoBody(e, r.Post, "/api/repositories/{owner}/{name}/issues/{number}/resume", h.ResumeIssue, append(loggedIn("tasks"), api.WithErrorResponses(http.StatusConflict))...)
	ownerActionNoBody(e, r.Post, "/api/repositories/{owner}/{name}/issues/{number}/start", h.StartIssue, append(loggedIn("tasks"), api.WithErrorResponses(http.StatusConflict))...)
	ownerActionNoBody(e, r.Post, "/api/repositories/{owner}/{name}/issues/{number}/stop", h.StopIssue, append(loggedIn("tasks"), api.WithErrorResponses(http.StatusConflict))...)
	ownerActionNoBody(e, r.Put, "/api/repositories/{owner}/{name}/issues/{number}/implementer", h.SetTaskImplementer, append(loggedIn("tasks"), api.WithErrorResponses(http.StatusUnprocessableEntity))...)
	ownerActionNoBody(e, r.Delete, "/api/repositories/{owner}/{name}/issues/{number}/implementer", h.ClearTaskImplementer, loggedIn("tasks")...)
	r.Get("/api/chat", h.GetChat, loggedIn("chat")...)
	r.Post("/api/chat/messages", h.SendChat, append(loggedIn("chat"), api.WithErrorResponses(http.StatusConflict))...)
	r.Get("/api/chat/messages/{id}/images/{position}", h.GetChatImage, append(loggedIn("chat"), api.WithResponseContentTypes(imageTypes...), api.WithErrorResponses(http.StatusNotFound))...)
	r.Post("/api/chat/stop", h.StopChat, loggedIn("chat")...)
	r.Post("/api/chat/seen", h.SeeChat, loggedIn("chat")...)
	r.Get("/api/unread", h.ListUnread, loggedIn("chat")...)
	r.Get("/api/inbox", h.ListInbox, loggedIn("inbox")...)
	ownerActionNoBody(e, r.Post, "/api/inbox/{id}/dismiss", h.Dismiss, append(loggedIn("inbox"), api.WithErrorResponses(http.StatusConflict))...)
	ownerActionNoBody(e, r.Post, "/api/inbox/{id}/send", h.SendAgain, loggedIn("inbox")...)
	ownerAction(e, r.Post, "/api/inbox/{id}/merge", h.MergeInboxItem, append(loggedIn("inbox"), api.WithErrorResponses(http.StatusNotFound, http.StatusConflict))...)
	ownerAction(e, r.Post, "/api/inbox/{id}/done", h.DoneInboxItem, append(loggedIn("inbox"), api.WithErrorResponses(http.StatusNotFound, http.StatusConflict))...)
	ownerAction(e, r.Post, "/api/inbox/{id}/answer", h.AnswerInboxItem, append(loggedIn("inbox"), api.WithErrorResponses(http.StatusBadRequest, http.StatusNotFound, http.StatusConflict))...)
	r.Get("/api/actions/{id}/brief", h.GetActionBrief, append(loggedIn("actions"), api.WithErrorResponses(http.StatusNotFound, http.StatusConflict))...)
	r.Get("/api/actions/{id}/recurring", h.GetActionRecurring, append(loggedIn("actions"), api.WithErrorResponses(http.StatusNotFound, http.StatusConflict))...)
	ownerAction(e, r.Post, "/api/actions/{id}/approve", h.ApproveAction, append(loggedIn("actions"), api.WithErrorResponses(http.StatusNotFound, http.StatusConflict))...)
	ownerAction(e, r.Post, "/api/actions/{id}/reject", h.RejectAction, append(loggedIn("actions"), api.WithErrorResponses(http.StatusNotFound, http.StatusConflict))...)
	r.Get("/api/pauses", h.ListPauses, loggedIn("pauses")...)
	ownerActionNoBody(e, r.Post, "/api/pauses/{harness}/resume", h.Resume, loggedIn("pauses")...)
	r.Get("/api/network", h.GetNetwork, loggedIn("network")...)
	r.Get("/api/switches", h.GetSwitches, loggedIn("switches")...)
	ownerActionNoBody(e, r.Put, "/api/switches/{kind}", h.SetSwitch, loggedIn("switches")...)
	r.Get("/api/roles", h.ListRoles, loggedIn("roles")...)
	ownerAction(e, r.Put, "/api/roles/{role}", h.SetRole, append(loggedIn("roles"), api.WithErrorResponses(http.StatusUnprocessableEntity))...)
	ownerAction(e, r.Delete, "/api/roles/{role}", h.ResetRole, append(loggedIn("roles"), api.WithErrorResponses(http.StatusUnprocessableEntity))...)
	ownerAction(e, r.Post, "/api/roles/implementer/bindings", h.AddImplementerBinding, append(loggedIn("roles"), api.WithErrorResponses(http.StatusUnprocessableEntity))...)
	ownerAction(e, r.Put, "/api/roles/implementer/bindings/{id}", h.SetImplementerBinding, append(loggedIn("roles"), api.WithErrorResponses(http.StatusNotFound, http.StatusUnprocessableEntity))...)
	ownerAction(e, r.Delete, "/api/roles/implementer/bindings/{id}", h.RemoveImplementerBinding, append(loggedIn("roles"), api.WithErrorResponses(http.StatusNotFound, http.StatusUnprocessableEntity))...)
	r.Get("/api/harnesses", h.ListHarnesses, loggedIn("harnesses")...)
	r.Get("/api/ci-stops", h.ListCIStops, loggedIn("ci-stops")...)
	r.Get("/api/drain", h.GetDrain, loggedIn("upgrade")...)
	ownerAction(e, r.Post, "/api/drain", h.StartDrain, loggedIn("upgrade")...)
	ownerActionNoBody(e, r.Delete, "/api/drain", h.CancelDrain, loggedIn("upgrade")...)
	r.Get("/api/upgrade", h.GetUpgrade, loggedIn("upgrade")...)
	ownerAction(e, r.Post, "/api/upgrade", h.StartUpgrade, append(loggedIn("upgrade"), api.WithErrorResponses(http.StatusConflict))...)
	ownerActionNoBody(e, r.Delete, "/api/upgrade", h.CancelUpgrade, loggedIn("upgrade")...)
	r.Get("/api/version", h.GetVersion, loggedIn("upgrade")...)
	r.Get("/api/release", h.GetRelease, loggedIn("upgrade")...)
	r.Get("/api/release/changes", h.ListReleaseChanges, append(loggedIn("upgrade"), api.WithErrorResponses(http.StatusConflict))...)
	r.Get("/api/github/apps", h.ListGitHubApps, loggedIn("github")...)
	r.Post("/api/github/manifest", h.CreateManifestForm, loggedIn("github")...)
	r.Get("/api/organizations", h.ListOrganizations, loggedIn("github")...)
	r.Get("/api/organizations/{organization}/mcp-servers", h.ListMcpServers, loggedIn("mcp-servers")...)
	ownerAction(e, r.Post, "/api/organizations/{organization}/mcp-servers", h.AddMcpServer, append(loggedIn("mcp-servers"), api.WithStatus(http.StatusCreated), api.WithErrorResponses(http.StatusConflict, http.StatusUnprocessableEntity))...)
	ownerAction(e, r.Put, "/api/organizations/{organization}/mcp-servers/{id}", h.ChangeMcpServer, append(loggedIn("mcp-servers"), api.WithErrorResponses(http.StatusNotFound, http.StatusConflict, http.StatusUnprocessableEntity))...)
	ownerActionNoBody(e, r.Delete, "/api/organizations/{organization}/mcp-servers/{id}", h.DeleteMcpServer, append(loggedIn("mcp-servers"), api.WithErrorResponses(http.StatusNotFound))...)
	r.Post("/api/organizations/{organization}/mcp-servers/{id}/oauth", h.StartMcpOAuth, append(loggedIn("mcp-servers"), api.WithErrorResponses(http.StatusNotFound, http.StatusUnprocessableEntity))...)
	ownerActionNoBody(e, r.Delete, "/api/organizations/{organization}/mcp-servers/{id}/oauth", h.DisconnectMcpOAuth, append(loggedIn("mcp-servers"), api.WithErrorResponses(http.StatusNotFound))...)
	ownerActionNoBody(e, r.Put, "/api/workstreams/{owner}/{name}/{number}/mcp-servers", h.SetWorkstreamMcpServers, append(loggedIn("workstreams"), api.WithErrorResponses(http.StatusNotFound, http.StatusUnprocessableEntity))...)
	r.Get("/api/checkup", h.GetCheckup, loggedIn("checkup")...)
	r.Get("/api/checkup/tools", h.GetCheckupTools, loggedIn("checkup")...)
	ownerAction(e, r.Post, "/api/checkup/tools/upgrade", h.UpgradeCheckupTool, append(loggedIn("checkup"), api.WithErrorResponses(http.StatusConflict))...)
	ownerAction(e, r.Put, "/api/checkup/tools/auto-upgrade", h.SetToolAutoUpgrade, append(loggedIn("checkup"), api.WithErrorResponses(http.StatusConflict))...)
	ownerAction(e, r.Put, "/api/checkup/issue-repository", h.SetIssueRepository, append(loggedIn("checkup"), api.WithErrorResponses(http.StatusConflict, http.StatusUnprocessableEntity))...)
	ownerActionNoBody(e, r.Post, "/api/checkup/fix", h.FixLabels, loggedIn("checkup")...)
	r.Get("/api/usage", h.GetUsage, append(loggedIn("usage"), api.WithErrorResponses(http.StatusBadRequest))...)
	r.Get("/api/usage/times", h.GetUsageTimes, append(loggedIn("usage"), api.WithErrorResponses(http.StatusBadRequest))...)
	r.Get("/api/usage/skills", h.GetUsageSkills, append(loggedIn("usage"), api.WithErrorResponses(http.StatusBadRequest))...)
	r.Get("/api/usage/quality", h.GetUsageQuality, append(loggedIn("usage"), api.WithErrorResponses(http.StatusBadRequest))...)
	r.Post("/api/voice/transcriptions", h.Transcribe, append(loggedIn("voice"), api.WithRequestContentTypes("audio/wav"))...)
	r.Get("/api/voice/language", h.GetVoiceLanguage, loggedIn("voice")...)
	r.Put("/api/voice/language", h.SetVoiceLanguage, append(loggedIn("voice"), api.WithErrorResponses(http.StatusUnprocessableEntity))...)
	r.Post("/api/voice/recordings", h.CreateRecording, loggedIn("voice")...)
	r.Post("/api/voice/recordings/{id}/chunks", h.SendChunk, append(loggedIn("voice"), api.WithRequestContentTypes("application/octet-stream"), api.WithErrorResponses(http.StatusNotFound, http.StatusConflict, http.StatusBadGateway, http.StatusServiceUnavailable))...)
	r.Post("/api/voice/recordings/{id}/finish", h.FinishRecording, append(loggedIn("voice"), api.WithErrorResponses(http.StatusNotFound))...)
	r.Get("/api/voice/conversions/{id}", h.GetConversion, append(loggedIn("voice"), api.WithErrorResponses(http.StatusNotFound))...)
	r.Get("/api/mcp-oauth/callback", h.McpOAuthCallback, redirect("mcp-servers")...)
	r.Get("/api/mcp-oauth/client", h.McpOAuthClient, api.WithTags("mcp-servers"), api.WithErrorResponses(http.StatusNotFound))
	r.Get("/api/github/manifest-callback", h.ManifestCallback, redirect("github")...)
	r.Get("/api/github/user-callback", h.UserCallback, redirect("github")...)
	mux.Handle("/api/", h.guard(limitBodies(routes)))
	return r
}

// limitBodies makes a request to SendChat, to AnswerInboxItem, to DoneInboxItem, to ApproveAction, to RejectAction, to
// Transcribe or to SendChunk fail when its body is larger than maxMessageBody, maxTranscriptionBody or maxChunkBody,
// before Gork reads the body into memory.
func limitBodies(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			switch path := r.URL.Path; {
			case path == "/api/chat/messages",
				strings.HasPrefix(path, "/api/inbox/") && (strings.HasSuffix(path, "/answer") || strings.HasSuffix(path, "/done")),
				strings.HasPrefix(path, "/api/actions/") && (strings.HasSuffix(path, "/approve") || strings.HasSuffix(path, "/reject")):
				r.Body = http.MaxBytesReader(w, r.Body, maxMessageBody)
			case path == "/api/voice/transcriptions":
				r.Body = http.MaxBytesReader(w, r.Body, maxTranscriptionBody)
			case strings.HasPrefix(path, "/api/voice/recordings/") && strings.HasSuffix(path, "/chunks"):
				r.Body = http.MaxBytesReader(w, r.Body, maxChunkBody)
			}
		}
		next.ServeHTTP(w, r)
	})
}

// redirect gives the options of a page where GitHub sends the browser. The page needs the cookie
// of a device login and sends the browser on with 303 See Other.
func redirect(tag string) []api.Option {
	return append(loggedIn(tag), api.WithStatus(http.StatusSeeOther), api.WithErrorResponses(http.StatusForbidden))
}

// loggedIn gives the options of a route that needs the cookie of a device login.
func loggedIn(tag string) []api.Option {
	return []api.Option{api.WithTags(tag), api.WithCookieAuth(sessionCookie), api.WithErrorResponses(http.StatusUnauthorized)}
}

type handlers struct {
	queries    *store.Queries
	auth       *auth.Auth
	github     *github.GitHub
	engine     *engine.Engine
	recordings *voice.Recordings
}
