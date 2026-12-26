package api

import (
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

const maxGoSocketBody = 1 << 20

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

type goPublish struct {
	Workstreams   bool             `json:"workstreams"`
	Pauses        bool             `json:"pauses"`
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

type goBackgroundRequest struct {
	Running bool `json:"running"`
}

type goPauseShownRequest struct {
	Until *string `json:"until"`
}

type goAuthRequest struct {
	Kind   string `json:"kind"`
	Label  string `json:"label"`
	Detail string `json:"detail"`
}

type goCountRequest struct {
	Mode string `json:"mode"`
}

type goSlotStartAnswer struct {
	CI bool `json:"ci"`
}

type goSlotEpochRequest struct {
	Epoch string `json:"epoch"`
}

type goSlotInputsRequest struct {
	CI bool `json:"ci"`
}

type goSlotWaitRequest struct {
	Wait   *engine.SlotWait `json:"wait"`
	Pauses bool             `json:"pauses"`
}

type goSlotTakenRequest struct {
	Ticket  int64 `json:"ticket"`
	Binding int64 `json:"binding"`
}

// GoSocketHandler serves the internal API of the Go host for the Bun server program: POST /internal/publish tells the
// clients that the Workstreams or a Transcript row changed, POST /internal/records adds a Record line to the chats of
// the Record, POST /internal/tools/list and POST /internal/tools/call serve the tools of the Go roles, POST
// /internal/chat-message adds a message of Mobius to a chat, POST /internal/reply-messages/add and /append add the
// reply text of a session to a chat, POST /internal/messages/{id}/deliver gives a chat message its delivery
// time, POST /internal/sessions/{id}/ended finishes the end of a session, POST /internal/role-bindings gives the Role bindings, POST
// /internal/agents/memory gives the state of the active agent list that only the memory of Go holds, POST
// /internal/gh-token gives the installation token of a session, POST /internal/sessions/{id}/background updates the
// background state of a session.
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
		if body.Pauses {
			e.PublishPauses()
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
	mux.HandleFunc("POST /internal/pause-roles", func(w http.ResponseWriter, _ *http.Request) {
		writeGoSocketJSON(w, map[string]any{"roles": e.PauseHarnesses()})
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
	mux.HandleFunc("POST /internal/sessions/{id}/count", func(w http.ResponseWriter, r *http.Request) {
		var body goCountRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		counted, err := e.CountSession(r.PathValue("id"), body.Mode)
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, map[string]bool{"counted": counted})
	})
	mux.HandleFunc("POST /internal/sessions/{id}/slot-start", func(w http.ResponseWriter, r *http.Request) {
		ci, err := e.SlotStart(r.Context(), r.PathValue("id"))
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, goSlotStartAnswer{CI: ci})
	})
	mux.HandleFunc("POST /internal/sessions/{id}/slot-epoch", func(w http.ResponseWriter, r *http.Request) {
		var body goSlotEpochRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.SlotEpoch(r.Context(), body.Epoch); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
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
		inQueue, binding, err := e.SlotTaken(r.Context(), r.PathValue("id"), body.Ticket, body.Binding)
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
	mux.HandleFunc("POST /internal/sessions/{id}/copy-skills", func(w http.ResponseWriter, r *http.Request) {
		if err := e.CopySkills(r.Context(), r.PathValue("id")); err != nil {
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
	mux.HandleFunc("POST /internal/role-bindings", func(w http.ResponseWriter, _ *http.Request) {
		writeGoSocketJSON(w, map[string]any{"roles": e.PauseRoleBindings()})
	})
	mux.HandleFunc("POST /internal/agents/memory", func(w http.ResponseWriter, r *http.Request) {
		memory, err := e.AgentsMemory(r.Context())
		if err != nil {
			writeGoSocketError(w, err)
			return
		}
		writeGoSocketJSON(w, memory)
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
	mux.HandleFunc("POST /internal/sessions/{id}/background", func(w http.ResponseWriter, r *http.Request) {
		var body goBackgroundRequest
		if !readGoSocketBody(w, r, &body) {
			return
		}
		if err := e.SetSessionBackground(r.PathValue("id"), body.Running); err != nil {
			writeGoSocketError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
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
	if err := json.NewDecoder(io.LimitReader(r.Body, maxGoSocketBody)).Decode(body); err != nil {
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
