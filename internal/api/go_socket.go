package api

import (
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/gork-labs/gork/pkg/gorkson"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

const maxGoSocketBody = 1 << 20

// maxGoSocketImagesBody is the size of 4 images of 5 MB as Base64 text, and 1 MB for the other fields.
const maxGoSocketImagesBody = 4*(5*1024*1024*4/3+4) + 1<<20

type goRecordChat struct {
	Organization string `json:"organization"`
	Repository   string `json:"repository"`
	Workstream   int64  `json:"workstream"`
}

type goRecord struct {
	Text             string            `json:"text"`
	Chats            []goRecordChat    `json:"chats"`
	Links            []engine.ChatLink `json:"links"`
	AllOrganizations bool              `json:"allOrganizations"`
}

type goChatMessage struct {
	Organization string `json:"organization"`
	Repository   string `json:"repository"`
	Workstream   int64  `json:"workstream"`
	Text         string `json:"text"`
}

type goReplyMessage struct {
	Organization string `json:"organization"`
	Repository   string `json:"repository"`
	Workstream   int64  `json:"workstream"`
	Author       string `json:"author"`
	Text         string `json:"text"`
}

type goReplyAppend struct {
	ID   int64  `json:"id"`
	Text string `json:"text"`
}

type goTranscriptRow struct {
	ID      int64  `json:"id"`
	Session int64  `json:"session"`
	Time    string `json:"time"`
	Kind    string `json:"kind"`
	JSON    string `json:"json"`
}

type goPublishUnread struct {
	Organization string `json:"organization"`
	Repository   string `json:"repository"`
	Workstream   int64  `json:"workstream"`
}

type goPublish struct {
	Workstreams    bool             `json:"workstreams"`
	CIStops        bool             `json:"ciStops"`
	Inbox          int64            `json:"inbox"`
	Message        int64            `json:"message"`
	Unread         *goPublishUnread `json:"unread"`
	Pauses         bool             `json:"pauses"`
	Switches       bool             `json:"switches"`
	RecurringTasks *struct {
		Repository string `json:"repository"`
		Number     int64  `json:"number"`
	} `json:"recurringTasks"`
	TranscriptRow *goTranscriptRow `json:"transcriptRow"`
	Folded        bool             `json:"folded"`
}

type goToolsListRequest struct {
	Session string `json:"session"`
	Role    string `json:"role"`
}

type goToolCallRequest struct {
	Session   string          `json:"session"`
	Role      string          `json:"role"`
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments"`
}

type goGHTokenRequest struct {
	Session string `json:"session"`
}

type goEndedRequest struct {
	Waited bool `json:"waited"`
}

type goPauseShownRequest struct {
	Until *string `json:"until"`
}

type goAuthRequest struct {
	Kind   string `json:"kind"`
	Label  string `json:"label"`
	Detail string `json:"detail"`
}

type goSlotStartAnswer struct {
	CI bool `json:"ci"`
}

type goOrganizationRequest struct {
	Organization string `json:"organization"`
}

type goCIBreakTask struct {
	Repository           string `json:"repository"`
	Issue                int64  `json:"issue"`
	WorkstreamRepository string `json:"workstreamRepository"`
	Workstream           int64  `json:"workstream"`
}

type goIssueSettingRequest struct {
	engine.IssueSettingSpec
	Current struct {
		Harness string `json:"harness"`
		Model   string `json:"model"`
		Effort  string `json:"effort"`
		Context int    `json:"context"`
		Max     int    `json:"max"`
	} `json:"current"`
	Next struct {
		Harness string `json:"harness"`
		Model   string `json:"model"`
		Effort  string `json:"effort"`
		Context int    `json:"context"`
		Max     int    `json:"max"`
	} `json:"next"`
	Harness string `json:"harness"`
	Model   string `json:"model"`
	Effort  string `json:"effort"`
}

type goRolesCheckRequest struct {
	Roles   []engine.RoleBindingSpec `json:"roles"`
	Changed []string                 `json:"changed"`
}

type goInboxDismissRequest struct {
	ID int64 `json:"id"`
}

type goItemAction struct {
	Action *PendingAction `gork:"action"`
}

type goLeadEvent struct {
	WorkstreamRepository string            `json:"workstreamRepository"`
	Workstream           int64             `json:"workstream"`
	Repository           string            `json:"repository"`
	Issue                int64             `json:"issue"`
	Kind                 string            `json:"kind"`
	Text                 string            `json:"text"`
	Links                []engine.ChatLink `json:"links"`
	// At is the time of the event. An empty At means now.
	At string `json:"at"`
}

type goChangelogPost struct {
	Organization string `json:"organization"`
	Text         string `json:"text"`
}

type goResearcherRegister struct {
	Session int64 `json:"session"`
	Spec    struct {
		Role                 string `json:"role"`
		Organization         string `json:"organization"`
		Repository           string `json:"repository"`
		WorkstreamRepository string `json:"workstreamRepository"`
		Workstream           int64  `json:"workstream"`
		Issue                *int64 `json:"issue"`
		Parent               *int64 `json:"parent"`
		Task                 int64  `json:"task"`
		Dir                  string `json:"dir"`
	} `json:"spec"`
	Binding struct {
		Harness string `json:"harness"`
		Model   string `json:"model"`
		Effort  string `json:"effort"`
		Context int    `json:"context"`
	} `json:"binding"`
	Level string `json:"level"`
}

type goJudgeRegister struct {
	goResearcherRegister
	Task int64 `json:"task"`
}

type goReviewerRegister struct {
	goResearcherRegister
	Task        int64  `json:"task"`
	PullRequest int64  `json:"pullRequest"`
	Head        string `json:"head"`
}

func (r goResearcherRegister) engineValues() (engine.OpenRequest, config.RoleBinding) {
	spec := engine.OpenRequest{
		Role: r.Spec.Role, Organization: r.Spec.Organization, Repository: r.Spec.Repository,
		WorkstreamRepository: r.Spec.WorkstreamRepository, Workstream: r.Spec.Workstream, Task: r.Spec.Task,
		Dir: r.Spec.Dir,
	}
	if r.Spec.Issue != nil {
		spec.Issue = sql.NullInt64{Int64: *r.Spec.Issue, Valid: true}
	}
	if r.Spec.Parent != nil {
		spec.Parent = sql.NullInt64{Int64: *r.Spec.Parent, Valid: true}
	}
	binding := config.RoleBinding{Harness: config.Harness(r.Binding.Harness), Model: r.Binding.Model, Effort: r.Binding.Effort, Context: r.Binding.Context}
	return spec, binding
}

type goResearcherPrepare struct {
	Session    int64  `json:"session"`
	Repository string `json:"repository"`
	Dir        string `json:"dir"`
	Question   string `json:"question"`
}

type goResearcherImage struct {
	MIMEType string `json:"mimeType"`
	Data     string `json:"data"`
}

type goResearcherPrepared struct {
	Prompt string              `json:"prompt"`
	Images []goResearcherImage `json:"images"`
}

type goOperatorPrepare struct {
	Session   int64  `json:"session"`
	Directory string `json:"directory"`
	Text      string `json:"text"`
}

type goOperatorReport struct {
	Repository string `json:"repository"`
	Workstream int64  `json:"workstream"`
	Text       string `json:"text"`
}

type goResearcherCopy struct {
	Repository string `json:"repository"`
	Dir        string `json:"dir"`
}

type goStopEventRequest struct {
	Task  int64  `json:"task"`
	Title string `json:"title"`
	Kind  string `json:"kind"`
	Text  string `json:"text"`
}

type goCuratorPrepare struct {
	Session    int64  `json:"session"`
	Repository string `json:"repository"`
}

type goCuratorIssue struct {
	Repository            string  `json:"repository"`
	MaintenanceRepository string  `json:"maintenanceRepository"`
	MaintenanceNumber     int64   `json:"maintenanceNumber"`
	Title                 string  `json:"title"`
	Body                  string  `json:"body"`
	BlockedBy             []int64 `json:"blockedBy"`
}

type goCuratorIssueSend struct {
	Repository string `json:"repository"`
	Issue      int64  `json:"issue"`
	Change     int64  `json:"change"`
}

type goCuratorDeliver struct {
	Organization string `json:"organization"`
	Text         string `json:"text"`
}

type goTriagerPrepare struct {
	Repository string `json:"repository"`
	Number     int64  `json:"number"`
}

type goTriagerFinish struct {
	goTriagerPrepare
	Text string `json:"text"`
}

type goSendOutgoingRequest struct {
	Repository string `json:"repository"`
	ID         int64  `json:"id"`
}

type goIncomingChangeRequest struct {
	Repository string                       `json:"repository"`
	Change     engine.IncomingChangeRequest `json:"change"`
}

type goSetIssueStateRequest struct {
	Repository string `json:"repository"`
	Number     int64  `json:"number"`
	State      string `json:"state"`
}

type goPostCommentRequest struct {
	Repository string `json:"repository"`
	Number     int64  `json:"number"`
	Text       string `json:"text"`
}

type goRepositoryRequest struct {
	Repository string `json:"repository"`
}

type goSlotInputsRequest struct {
	CI bool `json:"ci"`
}

type goSlotWaitRequest struct {
	Wait   *engine.SlotWait `json:"wait"`
	Pauses bool             `json:"pauses"`
}

type goSlotTakenRequest struct {
	Binding int64 `json:"binding"`
}

type goMergeItemsRequest struct {
	Repository string `json:"repository"`
	Issue      int64  `json:"issue"`
	Merging    int64  `json:"merging"`
	Reason     string `json:"reason"`
}

type goOwnerMessageImage struct {
	MIMEType string `json:"mimeType"`
	Data     []byte `json:"data"`
}

type goOwnerMessageRequest struct {
	ID           int64                  `json:"id"`
	Text         string                 `json:"text"`
	Images       []goOwnerMessageImage  `json:"images"`
	InboxItems   []engine.ChatInboxItem `json:"inboxItems"`
	Selections   []engine.ChatSelection `json:"selections"`
	Voice        bool                   `json:"voice"`
	VoiceSeconds int64                  `json:"voiceSeconds"`
}

func (r goOwnerMessageRequest) attachments() engine.Attachments {
	attachments := engine.Attachments{InboxItems: r.InboxItems, Selections: r.Selections, Voice: r.Voice, VoiceSeconds: r.VoiceSeconds}
	for _, image := range r.Images {
		attachments.Images = append(attachments.Images, engine.Image{MIMEType: image.MIMEType, Data: image.Data})
	}
	return attachments
}

type goDoneOwnerActionRequest struct {
	ID   int64  `json:"id"`
	Note string `json:"note"`
}

type goOwnerCommentRequest struct {
	Repository string `json:"repository"`
	Issue      int64  `json:"issue"`
	Body       string `json:"body"`
	Events     bool   `json:"events"`
}

type goAnswerCommentRequest struct {
	Repository string `json:"repository"`
	Issue      int64  `json:"issue"`
	Comment    int64  `json:"comment"`
}

type goApproveMergeRequest struct {
	ID     int64  `json:"id"`
	Commit string `json:"commit"`
}

type goApproveWaitingTaskRequest struct {
	Task int64 `json:"task"`
}

// GoSocketHandler serves the internal API of the Go host for the Bun server program: POST /internal/publish tells the
// clients that the Workstreams, the pauses, the switches or a Transcript row changed, POST /internal/poll/wake starts the poll at once, POST /internal/records adds a Record line to the chats of
// the Record, POST /internal/tools/list and POST /internal/tools/call serve the tools of the Go roles, POST
// /internal/chat-message adds a message of Mobius to a chat, POST /internal/reply-messages/add and /append add the
// reply text of a session to a chat, POST /internal/messages/{id}/deliver gives a chat message its delivery
// time, POST /internal/sessions/{id}/ended finishes the end of a session, POST
// /internal/agents/memory gives the state of the active agent list that only the memory of Go holds, POST
// /internal/gh-token gives the installation token of a session, POST /internal/skills/read gives the skill folders of the
// skill repository of an organization, POST /internal/skills/names gives the skill names that its history ever had, POST
// /internal/issue-bindings/store checks and stores a setting, and POST
// /internal/repositories/known tells if the Mobius App has access to a repository, POST /internal/roles/check
// runs the checks of a Role change, POST /internal/clock gives the time of the engine, POST /internal/roles/applied
// wakes the sessions that wait for a check slot, POST /internal/lead-events adds a Lead event, and POST
// /internal/inbox/merge-queue-place and /internal/inbox/action give the Inbox format of Bun the merge queue place of a
// ready for review item and the action of an approval item, and POST /internal/inbox/send-again cancels a waiting chat
// message and adds its copy to the chat, and POST /internal/inbox/owner-comment, /internal/inbox/answer-comment-events and /internal/inbox/close-question-items serve the answer route of the Inbox in Bun, and POST /internal/inbox/approve-merge checks, approves and marks the merge of a ready for review item. POST
// /internal/outgoing/send-labels sends the change of the state labels of an issue, and POST /internal/publish also sends an
// Inbox item, a chat message or an unread count to the clients. POST
// /internal/actions/withdraw, /internal/tasks/approve-waiting, /internal/lead-events/stop, /internal/comments/post and /internal/maintenance give the stop
// notices, the missing Workstream check, the todo close and the withdraw of the Bun server program their writes and reads, and POST
// /internal/outgoing/send gives the triage state of the Bun server program the send of its change, and POST
// /internal/triagers/register, /internal/triagers/prepare and /internal/triagers/finish give the Triagers of the Bun
// server program the reads and the writes of the Go roles, and POST /internal/curators/register, /internal/curators/prepare
// and /internal/curators/deliver give the same to the Curators of the Bun server program, and POST
// /internal/judges/register and /internal/judges/prepare give the Judge sessions of the Bun server program the run of
// the Go Judge and its prompt, and POST /internal/reviewers/register, /internal/reviewers/prepare and
// /internal/reviewers/needs give the Reviewer sessions the same.
func GoSocketHandler(e *engine.Engine) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /internal/publish", func(w http.ResponseWriter, r *http.Request) {
		var body goPublish
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if body.Workstreams {
			e.PublishWorkstreams()
		}
		if body.CIStops {
			e.PublishCIStops()
		}
		if body.Pauses {
			e.PublishPauses()
		}
		if body.Switches {
			e.PublishSwitches()
		}
		if body.RecurringTasks != nil {
			e.PublishRecurringTasks(body.RecurringTasks.Repository, body.RecurringTasks.Number)
		}
		if body.Inbox != 0 {
			if err := e.PublishInboxItem(r.Context(), body.Inbox); err != nil {
				writeGoSocketError(w, err)
				return
			}
		}
		if body.Message != 0 {
			if err := e.PublishMessage(r.Context(), body.Message); err != nil {
				writeGoSocketError(w, err)
				return
			}
		}
		if body.Unread != nil {
			if err := e.PublishUnread(r.Context(), engine.ChatKey{Organization: body.Unread.Organization, Repository: body.Unread.Repository, Workstream: body.Unread.Workstream}); err != nil {
				writeGoSocketError(w, err)
				return
			}
		}
		if body.TranscriptRow != nil {
			if err := e.PublishTranscriptRow(store.Transcript{
				ID:      body.TranscriptRow.ID,
				Session: body.TranscriptRow.Session,
				Time:    body.TranscriptRow.Time,
				Kind:    body.TranscriptRow.Kind,
				Json:    body.TranscriptRow.JSON,
			}, body.Folded); err != nil {
				writeError(w, http.StatusInternalServerError, err.Error())
				return
			}
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/poll/wake", func(w http.ResponseWriter, _ *http.Request) {
		e.WakePoll()
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/records", func(w http.ResponseWriter, r *http.Request) {
		var body goRecord
		if !readGoSocketBody(w, r, &body) {
			return
		}
		record := engine.Record{Text: body.Text, Links: body.Links}
		for _, chat := range body.Chats {
			record.Chats = append(record.Chats, engine.ChatKey{Organization: chat.Organization, Repository: chat.Repository, Workstream: chat.Workstream})
		}
		if body.AllOrganizations {
			for _, organization := range e.Organizations() {
				record.Chats = append(record.Chats, engine.ChatKey{Organization: organization})
			}
		}
		e.AddRecord(r.Context(), record)
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/chat-message", func(w http.ResponseWriter, r *http.Request) {
		var body goChatMessage
		if !readGoSocketBody(w, r, &body) {
			return
		}
		key := engine.ChatKey{Organization: body.Organization, Repository: body.Repository, Workstream: body.Workstream}
		if err := e.AddPauseMessage(r.Context(), key, body.Text); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/changelog/post", func(w http.ResponseWriter, r *http.Request) {
		var body goChangelogPost
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.PostChangelog(r.Context(), body.Organization, body.Text); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/reply-messages/add", func(w http.ResponseWriter, r *http.Request) {
		var body goReplyMessage
		if !readGoSocketBody(w, r, &body) {
			return
		}
		key := engine.ChatKey{Organization: body.Organization, Repository: body.Repository, Workstream: body.Workstream}
		id, err := e.AddReplyMessage(r.Context(), key, body.Author, body.Text)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]int64{"id": id})
	})
	mux.HandleFunc("POST /internal/reply-messages/append", func(w http.ResponseWriter, r *http.Request) {
		var body goReplyAppend
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.AppendReplyMessage(r.Context(), body.ID, body.Text); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/messages/{id}/deliver", func(w http.ResponseWriter, r *http.Request) {
		id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
		if err != nil {
			writeError(w, http.StatusBadRequest, "The message id is not valid.")
			return
		}
		if err := e.DeliverMessage(r.Context(), id); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/sessions/{id}/pause-session", func(w http.ResponseWriter, r *http.Request) {
		session, err := e.SessionPause(r.Context(), r.PathValue("id"))
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]any{"session": session})
	})
	mux.HandleFunc("POST /internal/sessions/{id}/moves", func(w http.ResponseWriter, r *http.Request) {
		moves, err := e.SessionMovesOnPause(r.Context(), r.PathValue("id"))
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]bool{"moves": moves})
	})
	mux.HandleFunc("POST /internal/pause-roles", func(w http.ResponseWriter, r *http.Request) {
		roles, err := e.PauseHarnesses(r.Context())
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]any{"roles": roles})
	})
	mux.HandleFunc("POST /internal/sessions/{id}/pause-shown", func(w http.ResponseWriter, r *http.Request) {
		var body goPauseShownRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.ShowSessionPause(r.Context(), r.PathValue("id"), body.Until); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/sessions/{id}/auth", func(w http.ResponseWriter, r *http.Request) {
		var body goAuthRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.AuthSession(r.PathValue("id"), body.Kind, body.Label, body.Detail); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/drain/changed", func(w http.ResponseWriter, _ *http.Request) {
		e.TellDrainCount()
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/sessions/{id}/slot-start", func(w http.ResponseWriter, r *http.Request) {
		ci, err := e.SlotStart(r.Context(), r.PathValue("id"))
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, goSlotStartAnswer{CI: ci})
	})
	mux.HandleFunc("POST /internal/sessions/{id}/slot-inputs", func(w http.ResponseWriter, r *http.Request) {
		var body goSlotInputsRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		inputs, err := e.SlotInputs(r.Context(), r.PathValue("id"), body.CI)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, inputs)
	})
	mux.HandleFunc("POST /internal/sessions/{id}/slot-wait", func(w http.ResponseWriter, r *http.Request) {
		var body goSlotWaitRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.SlotWait(r.Context(), r.PathValue("id"), body.Wait, body.Pauses); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/sessions/{id}/slot-taken", func(w http.ResponseWriter, r *http.Request) {
		var body goSlotTakenRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		inQueue, binding, err := e.SlotTaken(r.Context(), r.PathValue("id"), body.Binding)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]any{"inQueue": inQueue, "harness": binding.Harness, "model": binding.Model, "effort": binding.Effort})
	})
	mux.HandleFunc("POST /internal/sessions/{id}/node", func(w http.ResponseWriter, r *http.Request) {
		if err := e.PublishSessionNode(r.Context(), r.PathValue("id")); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/sessions/{id}/open-inputs", func(w http.ResponseWriter, r *http.Request) {
		inputs, err := e.OpenInputs(r.Context(), r.PathValue("id"))
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, inputs)
	})
	mux.HandleFunc("POST /internal/sessions/{id}/ended", func(w http.ResponseWriter, r *http.Request) {
		var body goEndedRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.SessionEnded(r.Context(), r.PathValue("id"), body.Waited); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/agents/memory", func(w http.ResponseWriter, r *http.Request) {
		memory, err := e.AgentsMemory(r.Context())
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, memory)
	})
	mux.HandleFunc("POST /internal/skills/read", func(w http.ResponseWriter, r *http.Request) {
		var body goOrganizationRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		read, err := e.ReadSkillRepository(r.Context(), body.Organization)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, read)
	})
	mux.HandleFunc("POST /internal/skills/names", func(w http.ResponseWriter, r *http.Request) {
		var body goOrganizationRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		names, err := e.SkillNamesEver(r.Context(), body.Organization)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]any{"names": names})
	})
	mux.HandleFunc("POST /internal/issue-bindings/store", func(w http.ResponseWriter, r *http.Request) {
		var body goIssueSettingRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		err := e.StoreIssueSetting(r.Context(), body.IssueSettingSpec, config.RoleBinding{Harness: config.Harness(body.Current.Harness), Model: body.Current.Model, Effort: body.Current.Effort, Context: body.Current.Context, Max: body.Current.Max}, config.RoleBinding{Harness: config.Harness(body.Next.Harness), Model: body.Next.Model, Effort: body.Next.Effort, Context: body.Next.Context, Max: body.Next.Max}, config.Harness(body.Harness), body.Model, body.Effort)
		if engine.Refused(err) {
			writeGoSocketJSON(w, map[string]string{"refused": err.Error()})
			return
		}
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]string{"refused": ""})
	})
	mux.HandleFunc("POST /internal/roles/check", func(w http.ResponseWriter, r *http.Request) {
		var body goRolesCheckRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		writeGoSocketJSON(w, map[string]string{"refused": e.CheckRoleSpecs(body.Roles, body.Changed)})
	})
	mux.HandleFunc("POST /internal/clock", func(w http.ResponseWriter, _ *http.Request) {
		writeGoSocketJSON(w, map[string]string{"now": e.Now().UTC().Format(time.RFC3339Nano)})
	})
	mux.HandleFunc("POST /internal/lead-events", func(w http.ResponseWriter, r *http.Request) {
		var body goLeadEvent
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.AddLeadEvent(r.Context(), body.WorkstreamRepository, body.Workstream, body.Repository, body.Issue, body.Kind, body.Text, body.At, body.Links...); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/lead-events/id", func(w http.ResponseWriter, r *http.Request) {
		var body goLeadEvent
		if !readGoSocketBody(w, r, &body) {
			return
		}
		id, err := e.AddLeadEventWithID(r.Context(), body.WorkstreamRepository, body.Workstream, body.Repository, body.Issue, body.Kind, body.Text, body.At, body.Links...)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]int64{"id": id})
	})
	registerSession := func(w http.ResponseWriter, r *http.Request) {
		var body goResearcherRegister
		if !readGoSocketBody(w, r, &body) {
			return
		}
		spec, binding := body.engineValues()
		e.RegisterBunSession(body.Session, spec, binding, body.Level)
		w.WriteHeader(http.StatusNoContent)
	}
	mux.HandleFunc("POST /internal/researchers/register", registerSession)
	mux.HandleFunc("POST /internal/operators/register", registerSession)
	mux.HandleFunc("POST /internal/researchers/prepare", func(w http.ResponseWriter, r *http.Request) {
		var body goResearcherPrepare
		if !readGoSocketBody(w, r, &body) {
			return
		}
		prompt, images, err := e.PrepareResearcher(r.Context(), body.Session, body.Repository, body.Dir, body.Question)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		encoded := make([]goResearcherImage, 0, len(images))
		for _, image := range images {
			encoded = append(encoded, goResearcherImage{MIMEType: image.MIMEType, Data: base64.StdEncoding.EncodeToString(image.Data)})
		}
		writeGoSocketJSON(w, goResearcherPrepared{Prompt: prompt, Images: encoded})
	})
	mux.HandleFunc("POST /internal/researchers/remove-copy", func(w http.ResponseWriter, r *http.Request) {
		var body goResearcherCopy
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.RemoveResearcherCopy(r.Context(), body.Repository, body.Dir); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/researchers/deliver", func(w http.ResponseWriter, r *http.Request) {
		var body engine.ResearcherReport
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.DeliverResearcherReport(r.Context(), body); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/operators/prepare", func(w http.ResponseWriter, r *http.Request) {
		var body goOperatorPrepare
		if !readGoSocketBody(w, r, &body) {
			return
		}
		prompt, images, err := e.PrepareOperator(r.Context(), body.Session, body.Directory, body.Text)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		encoded := make([]goResearcherImage, 0, len(images))
		for _, image := range images {
			encoded = append(encoded, goResearcherImage{MIMEType: image.MIMEType, Data: base64.StdEncoding.EncodeToString(image.Data)})
		}
		writeGoSocketJSON(w, goResearcherPrepared{Prompt: prompt, Images: encoded})
	})
	mux.HandleFunc("POST /internal/operators/deliver", func(w http.ResponseWriter, r *http.Request) {
		var body goOperatorReport
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.DeliverOperatorReport(r.Context(), body.Repository, body.Workstream, body.Text); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/inbox/merge-queue-place", func(w http.ResponseWriter, r *http.Request) {
		var body goInboxDismissRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		item, err := e.Queries().GetInboxItem(r.Context(), body.ID)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		place, size, err := e.MergeQueuePlaceOfItem(r.Context(), item)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]any{"place": place, "size": size})
	})
	mux.HandleFunc("POST /internal/inbox/action", func(w http.ResponseWriter, r *http.Request) {
		var body goInboxDismissRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		item, err := e.Queries().GetInboxItem(r.Context(), body.ID)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		h := &handlers{queries: e.Queries(), engine: e}
		action, err := h.actionOfItem(r.Context(), item)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		data, err := (&gorkson.Marshaler{}).MarshalToJSON(goItemAction{Action: action})
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(data)
	})
	mux.HandleFunc("POST /internal/inbox/send-again", func(w http.ResponseWriter, r *http.Request) {
		var body goInboxDismissRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		outcome, err := e.SendAgainCopy(r.Context(), body.ID)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]string{"outcome": outcome})
	})
	mux.HandleFunc("POST /internal/inbox/post-owner-message", func(w http.ResponseWriter, r *http.Request) {
		var body goOwnerMessageRequest
		if !readGoSocketBodyLimited(w, r, &body, maxGoSocketImagesBody) {
			return
		}
		if err := e.PostOwnerMessage(r.Context(), body.ID, body.Text, body.attachments()); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/inbox/add-display-only-owner-message", func(w http.ResponseWriter, r *http.Request) {
		var body goOwnerMessageRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.AddDisplayOnlyOwnerMessage(r.Context(), body.ID, body.Text, body.attachments()); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/inbox/done-owner-action", func(w http.ResponseWriter, r *http.Request) {
		var body goDoneOwnerActionRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		action, err := e.DoneOwnerAction(r.Context(), body.ID, body.Note)
		if engine.Refused(err) {
			writeGoSocketJSON(w, map[string]string{"refused": err.Error()})
			return
		}
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]string{"refused": "", "action": action.Action, "next": action.Next})
	})
	mux.HandleFunc("POST /internal/inbox/owner-comment", func(w http.ResponseWriter, r *http.Request) {
		var body goOwnerCommentRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		comment, err := e.OwnerComment(r.Context(), body.Repository, body.Issue, body.Body, body.Events)
		if engine.Refused(err) {
			writeGoSocketJSON(w, map[string]any{"refused": err.Error(), "id": 0, "url": ""})
			return
		}
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]any{"refused": "", "id": comment.GetID(), "url": comment.GetHTMLURL()})
	})
	mux.HandleFunc("POST /internal/inbox/answer-comment-events", func(w http.ResponseWriter, r *http.Request) {
		var body goAnswerCommentRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.AnswerCommentEvents(r.Context(), body.Repository, body.Issue, body.Comment); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/inbox/close-question-items", func(w http.ResponseWriter, r *http.Request) {
		var body goMergeItemsRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.CloseQuestionItems(r.Context(), body.Repository, body.Issue); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/inbox/approve-merge", func(w http.ResponseWriter, r *http.Request) {
		var body goApproveMergeRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.ApproveMerge(r.Context(), body.ID, body.Commit); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/outgoing/send-labels", func(w http.ResponseWriter, r *http.Request) {
		var body goSendOutgoingRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.SendLabels(r.Context(), body.Repository, body.ID); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/tasks/approve-waiting", func(w http.ResponseWriter, r *http.Request) {
		var body goApproveWaitingTaskRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.ApproveWaitingTask(r.Context(), body.Task); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/actions/withdraw", func(w http.ResponseWriter, r *http.Request) {
		var body goInboxDismissRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		withdrawn, err := e.WithdrawAction(r.Context(), body.ID)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]bool{"withdrawn": withdrawn})
	})
	mux.HandleFunc("POST /internal/lead-events/stop", func(w http.ResponseWriter, r *http.Request) {
		var body goStopEventRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.AddStopEvent(r.Context(), body.Task, body.Title, body.Kind, body.Text); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/comments/post", func(w http.ResponseWriter, r *http.Request) {
		var body goPostCommentRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.PostComment(r.Context(), body.Repository, body.Number, body.Text); err != nil {
			if github.NotFound(err) {
				writeError(w, http.StatusNotFound, err.Error())
				return
			}
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/triagers/register", func(w http.ResponseWriter, r *http.Request) {
		var body goResearcherRegister
		if !readGoSocketBody(w, r, &body) {
			return
		}
		spec, binding := body.engineValues()
		dir, settings, err := e.RegisterTriager(body.Session, spec, binding, body.Level)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]any{"dir": dir, "settings": settings})
	})
	mux.HandleFunc("POST /internal/triagers/prepare", func(w http.ResponseWriter, r *http.Request) {
		var body goTriagerPrepare
		if !readGoSocketBody(w, r, &body) {
			return
		}
		over, prompt, err := e.PrepareTriager(r.Context(), body.Repository, body.Number)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]any{"over": over, "prompt": prompt})
	})
	mux.HandleFunc("POST /internal/triagers/finish", func(w http.ResponseWriter, r *http.Request) {
		var body goTriagerFinish
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.FinishTriager(r.Context(), body.Repository, body.Number, body.Text); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/judges/register", func(w http.ResponseWriter, r *http.Request) {
		var body goJudgeRegister
		if !readGoSocketBody(w, r, &body) {
			return
		}
		spec, binding := body.engineValues()
		if err := e.RegisterJudge(body.Task, body.Session, spec, binding, body.Level); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/judges/prepare", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Task int64 `json:"task"`
		}
		if !readGoSocketBody(w, r, &body) {
			return
		}
		prompt, err := e.PrepareJudge(r.Context(), body.Task)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]string{"prompt": prompt})
	})
	mux.HandleFunc("POST /internal/reviewers/register", func(w http.ResponseWriter, r *http.Request) {
		var body goReviewerRegister
		if !readGoSocketBody(w, r, &body) {
			return
		}
		spec, binding := body.engineValues()
		if err := e.RegisterReviewer(body.Task, body.Session, body.PullRequest, body.Head, spec, binding, body.Level); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/reviewers/prepare", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Task int64  `json:"task"`
			Base string `json:"base"`
		}
		if !readGoSocketBody(w, r, &body) {
			return
		}
		prepared, err := e.PrepareReviewer(r.Context(), body.Task, body.Base)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, prepared)
	})
	mux.HandleFunc("POST /internal/reviewers/needs", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Task int64 `json:"task"`
		}
		if !readGoSocketBody(w, r, &body) {
			return
		}
		reported, err := e.ReviewerNeedsReported(body.Task)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]bool{"reported": reported})
	})
	mux.HandleFunc("POST /internal/curators/register", func(w http.ResponseWriter, r *http.Request) {
		var body goResearcherRegister
		if !readGoSocketBody(w, r, &body) {
			return
		}
		spec, binding := body.engineValues()
		dir, settings, err := e.RegisterCurator(body.Session, spec, binding, body.Level)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]any{"dir": dir, "settings": settings})
	})
	mux.HandleFunc("POST /internal/curators/prepare", func(w http.ResponseWriter, r *http.Request) {
		var body goCuratorPrepare
		if !readGoSocketBody(w, r, &body) {
			return
		}
		prepared, err := e.PrepareCurator(r.Context(), body.Session, body.Repository)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, prepared)
	})
	mux.HandleFunc("POST /internal/curators/issue-request", func(w http.ResponseWriter, r *http.Request) {
		var body goCuratorIssue
		if !readGoSocketBody(w, r, &body) {
			return
		}
		request, err := e.PrepareCuratorIssue(r.Context(), body.Repository, body.MaintenanceRepository, body.MaintenanceNumber, body.Title, body.Body, body.BlockedBy)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, request)
	})
	mux.HandleFunc("POST /internal/curators/issue-send", func(w http.ResponseWriter, r *http.Request) {
		var body goCuratorIssueSend
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.SendCuratorIssue(r.Context(), body.Repository, body.Issue, body.Change); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/organizations/issue-repository", func(w http.ResponseWriter, r *http.Request) {
		var body goOrganizationRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		repository, refusal, err := e.IssueRepositoryOf(r.Context(), body.Organization)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]string{"repository": repository, "refusal": refusal})
	})
	mux.HandleFunc("POST /internal/ci-breaks/dispatch", func(w http.ResponseWriter, r *http.Request) {
		var body goCIBreakTask
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.DispatchCIBreakTask(r.Context(), body.Repository, body.Issue, body.WorkstreamRepository, body.Workstream); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/ci-breaks/start-implementer", func(w http.ResponseWriter, r *http.Request) {
		var body goCIBreakTask
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.StartCIBreakImplementer(r.Context(), body.Repository, body.Issue, body.WorkstreamRepository, body.Workstream); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/curators/deliver", func(w http.ResponseWriter, r *http.Request) {
		var body goCuratorDeliver
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.DeliverCuratorResult(r.Context(), body.Organization, body.Text); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/outgoing/send", func(w http.ResponseWriter, r *http.Request) {
		var body goSendOutgoingRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.SendOutgoing(r.Context(), body.Repository, body.ID); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/incoming/apply-state-labels", func(w http.ResponseWriter, r *http.Request) {
		var body goIncomingChangeRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.ApplyStateLabelsChange(r.Context(), body.Repository, body.Change); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/incoming/started", func(w http.ResponseWriter, r *http.Request) {
		var body goIncomingChangeRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.AddStartedRecord(r.Context(), body.Repository, body.Change); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/workstreams/apply-level", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Repository string `json:"repository"`
			Number     int64  `json:"number"`
			Level      string `json:"level"`
		}
		if !readGoSocketBody(w, r, &body) {
			return
		}
		e.ApplyLevel(r.Context(), body.Repository, body.Number, body.Level)
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/workstreams/set-level", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Repository string `json:"repository"`
			Number     int64  `json:"number"`
			Title      string `json:"title"`
			Level      string `json:"level"`
		}
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.SetLevel(r.Context(), body.Repository, body.Number, body.Title, body.Level); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/workstreams/creator-closed", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Repository string `json:"repository"`
			Number     int64  `json:"number"`
			Creator    int64  `json:"creator"`
			Title      string `json:"title"`
			Reason     string `json:"reason"`
		}
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.StoreCreatorClosed(r.Context(), body.Repository, body.Number, body.Creator, body.Title, body.Reason); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/workstreams/stop", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Repository string `json:"repository"`
			Number     int64  `json:"number"`
		}
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.StopWorkstream(r.Context(), body.Repository, body.Number); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /internal/issues/set-state", func(w http.ResponseWriter, r *http.Request) {
		var body goSetIssueStateRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		changed, err := e.SetCopiedIssueState(r.Context(), body.Repository, body.Number, body.State)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]int64{"changed": changed})
	})
	mux.HandleFunc("POST /internal/maintenance", func(w http.ResponseWriter, r *http.Request) {
		var body goOrganizationRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		has, err := e.HasMaintenance(r.Context(), body.Organization)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]bool{"has": has})
	})
	mux.HandleFunc("POST /internal/repositories/known", func(w http.ResponseWriter, r *http.Request) {
		var body goRepositoryRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		writeGoSocketJSON(w, map[string]bool{"known": e.HasRepository(body.Repository)})
	})
	mux.HandleFunc("POST /internal/tools/list", func(w http.ResponseWriter, r *http.Request) {
		var body goToolsListRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		tools, err := e.GoToolsList(r.Context(), body.Session, body.Role)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]any{"tools": tools})
	})
	mux.HandleFunc("POST /internal/tools/call", func(w http.ResponseWriter, r *http.Request) {
		var body goToolCallRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		result, err := e.GoToolCall(r.Context(), body.Session, body.Role, body.Name, body.Arguments)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, result)
	})
	mux.HandleFunc("POST /internal/gh-token", func(w http.ResponseWriter, r *http.Request) {
		var body goGHTokenRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		token, err := e.GoGHToken(r.Context(), body.Session)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]string{"token": token})
	})
	return mux
}

func writeGoSocketError(w http.ResponseWriter, err error) {
	status := http.StatusInternalServerError
	if engine.Refused(err) {
		status = http.StatusBadRequest
	}
	writeError(w, status, err.Error())
}

func writeGoSocketJSON(w http.ResponseWriter, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(value)
}

func readGoSocketBody(w http.ResponseWriter, r *http.Request, body any) bool {
	return readGoSocketBodyLimited(w, r, body, maxGoSocketBody)
}

func readGoSocketBodyLimited(w http.ResponseWriter, r *http.Request, body any, limit int64) bool {
	if err := json.NewDecoder(io.LimitReader(r.Body, limit)).Decode(body); err != nil {
		writeError(w, http.StatusBadRequest, "The body is not valid.")
		return false
	}
	return true
}

// ServeGoSocket serves GoSocketHandler on the Unix socket at path, and gives the function that stops it.
func ServeGoSocket(e *engine.Engine, path string) (func(), error) {
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	listener, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	server := &http.Server{Handler: GoSocketHandler(e), ReadHeaderTimeout: 10 * time.Second}
	go func() { _ = server.Serve(listener) }()
	return func() { _ = server.Close() }, nil
}
