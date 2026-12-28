package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

func TestGoSocketAnswers400ForUnknownSessionAnd204ForTranscriptRowPublish(t *testing.T) {
	db, err := store.Open(t.Context(), filepath.Join(t.TempDir(), "mobius.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	e := engine.New(db, nil, &config.Config{}, engine.Agents{})
	handler := GoSocketHandler(e)

	publishReq := httptest.NewRequest(
		http.MethodPost,
		"/internal/publish",
		strings.NewReader(`{"workstreams":false,"transcriptRow":{"id":7,"session":1,"time":"2026-10-05T00:00:00Z","kind":"mcp_call","json":"{\"arguments\":{},\"result\":\"ok\",\"tool\":\"list_tasks\"}"}}`),
	)
	publishRec := httptest.NewRecorder()
	handler.ServeHTTP(publishRec, publishReq)
	if publishRec.Code != http.StatusNoContent {
		t.Fatalf("publish status = %d, body = %s", publishRec.Code, publishRec.Body.String())
	}

	drainReq := httptest.NewRequest(http.MethodPost, "/internal/drain/changed", strings.NewReader(`{}`))
	drainRec := httptest.NewRecorder()
	handler.ServeHTTP(drainRec, drainReq)
	if drainRec.Code != http.StatusNoContent {
		t.Fatalf("drain changed status = %d, body = %s", drainRec.Code, drainRec.Body.String())
	}

	for _, testCase := range []struct {
		method string
		path   string
		body   string
		want   string
	}{
		{http.MethodPost, "/internal/tools/list", `{"session":"999","role":"lead"}`, "The session 999 is not open."},
		{http.MethodPost, "/internal/tools/call", `{"session":"999","role":"lead","name":"list_tasks","arguments":{}}`, "The session 999 is not open."},
		{http.MethodPost, "/internal/gh-token", `{"session":"999"}`, "The session 999 is not open."},
		{http.MethodPost, "/internal/sessions/abc/background", `{"running":true}`, `Invalid session "abc".`},
		{http.MethodPost, "/internal/sessions/999/pause-session", `{}`, "The session 999 is not open."},
		{http.MethodPost, "/internal/sessions/999/moves", `{}`, "The session 999 is not open."},
		{http.MethodPost, "/internal/sessions/999/pause-shown", `{"until":null}`, "The session 999 is not open."},
		{http.MethodPost, "/internal/sessions/999/slot-start", `{}`, "The session 999 is not open."},
		{http.MethodPost, "/internal/sessions/999/slot-inputs", `{"ci":false}`, "The session 999 is not open."},
		{http.MethodPost, "/internal/sessions/999/slot-wait", `{"wait":null,"pauses":false}`, "The session 999 is not open."},
		{http.MethodPost, "/internal/sessions/999/slot-taken", `{"binding":0}`, "The session 999 is not open."},
		{http.MethodPost, "/internal/sessions/abc/node", `{}`, `Invalid session "abc".`},
		{http.MethodPost, "/internal/sessions/999/copy-skills", `{}`, "The session 999 is not open."},
		{http.MethodPost, "/internal/sessions/999/open-inputs", `{}`, "The session 999 is not open."},
		{http.MethodPost, "/internal/messages/abc/deliver", `{}`, "The message id is not valid."},
		{http.MethodPost, "/internal/tools/list", `{`, "The body is not valid."},
	} {
		req := httptest.NewRequest(testCase.method, testCase.path, strings.NewReader(testCase.body))
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Errorf("%s %s: status = %d, want 400 (body=%s)", testCase.method, testCase.path, rec.Code, rec.Body.String())
			continue
		}
		var payload struct {
			Error string `json:"error"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
			t.Errorf("%s %s: decode %q: %v", testCase.method, testCase.path, rec.Body.String(), err)
			continue
		}
		if payload.Error != testCase.want {
			t.Errorf("%s %s: error = %q, want %q", testCase.method, testCase.path, payload.Error, testCase.want)
		}
	}
}
