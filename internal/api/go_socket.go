package api

import (
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/engine"
)

const maxGoSocketBody = 1 << 20

type goRecordChat struct {
	Organization string `json:"organization"`
	Repository   string `json:"repository"`
	Workstream   int64  `json:"workstream"`
}

type goRecord struct {
	Text  string            `json:"text"`
	Chats []goRecordChat    `json:"chats"`
	Links []engine.ChatLink `json:"links"`
}

type goPublish struct {
	Workstreams bool `json:"workstreams"`
}

// GoSocketHandler serves the internal API of the Go host for the Bun server program: POST /internal/publish tells the
// clients that the Workstreams changed, and POST /internal/records adds a Record line to the chats of the Record.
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
		e.AddRecord(r.Context(), record)
		w.WriteHeader(http.StatusNoContent)
	})
	return mux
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
