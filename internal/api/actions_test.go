package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

func TestAnActionGivesTheStoredOldBrief(t *testing.T) {
	handler, db := testGoSocket(t)
	exec(t, db, `INSERT INTO inbox_items (id, kind, organization, repository, workstream_repository, workstream, issue, text, link, time) VALUES
		(1, 'approval', 'owner', 'owner/shop', 'owner/shop', 12, 0, '', '', '2026-10-04T10:00:00Z')`)
	exec(t, db, `INSERT INTO pending_actions (id, organization, repository, workstream, issue, role, tool, arguments, state, time, inbox_item, old_brief) VALUES
		(1, 'owner', 'owner/shop', 12, 0, 'lead', 'edit_workstream', '{"brief":"New.","reason":"Why."}', 'done', '2026-10-04T10:00:00Z', 1, 'Old.')`)

	found := listedActions(t, handler, 1)[1]

	if found.OldBrief != "Old." {
		t.Errorf("OldBrief = %q", found.OldBrief)
	}
}

func TestAnActionGivesItsArgumentsInTheOrderOfItsTool(t *testing.T) {
	handler, db := testGoSocket(t)
	exec(t, db, `INSERT INTO inbox_items (id, kind, organization, repository, workstream_repository, workstream, issue, text, link, time) VALUES
		(1, 'approval', 'owner', 'owner/shop', 'owner/shop', 12, 0, '', '', '2026-10-04T10:00:00Z')`)
	exec(t, db, `INSERT INTO pending_actions (id, organization, repository, workstream, issue, role, tool, arguments, state, time, inbox_item) VALUES
		(1, 'owner', 'owner/shop', 12, 0, 'lead', 'edit_workstream', '{"brief":"New.","reason":"Why."}', 'pending', '2026-10-04T10:00:00Z', 1)`)

	var names []string
	for _, argument := range listedActions(t, handler, 1)[1].Arguments {
		names = append(names, argument.Name)
	}

	if want := []string{"reason", "brief"}; !slices.Equal(names, want) {
		t.Errorf("names = %v, want %v", names, want)
	}
}

func TestAnActionGivesTheLabelsOfItsLabelsArgument(t *testing.T) {
	handler, db := testGoSocket(t)
	exec(t, db, `INSERT INTO inbox_items (id, kind, organization, repository, workstream_repository, workstream, issue, text, link, time) VALUES
		(1, 'approval', 'owner', '', '', 0, 0, '', '', '2026-10-04T10:00:00Z')`)
	exec(t, db, `INSERT INTO pending_actions (id, organization, repository, workstream, issue, role, tool, arguments, state, time, inbox_item) VALUES
		(1, 'owner', '', 0, 0, 'coordinator', 'create_workstream', '{"title":"Plans","labels":["mobius:maintenance","mobius:evergreen","other"],"brief":"Brief."}', 'pending', '2026-10-04T10:00:00Z', 1)`)

	found := listedActions(t, handler, 1)[1]

	want := []ActionLabel{{Name: "mobius:maintenance", Color: "BFDADC"}, {Name: "mobius:evergreen", Color: "0052CC"}, {Name: "other"}}
	for _, argument := range found.Arguments {
		if argument.Name != "labels" {
			if argument.Labels == nil || len(argument.Labels) != 0 {
				t.Errorf("%s: Labels = %v", argument.Name, argument.Labels)
			}
			continue
		}
		if !slices.Equal(argument.Labels, want) {
			t.Errorf("Labels = %v, want %v", argument.Labels, want)
		}
	}
}

func TestAnActionOfALeadGivesItsWorkstreamAndAnActionOfTheCoordinatorGivesNone(t *testing.T) {
	handler, db := testGoSocket(t)
	exec(t, db, `INSERT INTO workstreams (repository, number, title) VALUES ('owner/shop', 12, 'Checkout')`)
	exec(t, db, `INSERT INTO inbox_items (id, kind, organization, repository, workstream_repository, workstream, issue, text, link, time) VALUES
		(1, 'approval', 'owner', 'owner/shop', 'owner/shop', 12, 0, '', '', '2026-10-04T10:00:00Z'),
		(2, 'approval', 'owner', 'owner/shop', 'owner/shop', 12, 0, '', '', '2026-10-04T10:00:01Z'),
		(3, 'approval', 'owner', 'owner/shop', 'owner/shop', 40, 0, '', '', '2026-10-04T10:00:02Z')`)
	exec(t, db, `INSERT INTO pending_actions (id, organization, repository, workstream, issue, role, tool, arguments, state, time, inbox_item) VALUES
		(1, 'owner', 'owner/shop', 12, 0, 'lead', 'message_lead', '{"workstream":13,"text":"Hi."}', 'pending', '2026-10-04T10:00:00Z', 1),
		(2, 'owner', '', 0, 0, 'coordinator', 'message_lead', '{"workstream":13,"text":"Hi."}', 'pending', '2026-10-04T10:00:01Z', 2),
		(3, 'owner', 'owner/shop', 40, 0, 'lead', 'message_lead', '{"workstream":13,"text":"Hi."}', 'pending', '2026-10-04T10:00:02Z', 3)`)

	actions := listedActions(t, handler, 1, 2, 3)

	if got, want := actions[1].Sender, (&ActionSender{Repository: "owner/shop", Number: 12, Title: "Checkout"}); got == nil || *got != *want {
		t.Errorf("sender of the Lead = %+v", got)
	}
	if actions[2].Sender != nil {
		t.Errorf("sender of the Coordinator = %+v", actions[2].Sender)
	}
	if got, want := actions[3].Sender, (&ActionSender{Repository: "owner/shop", Number: 40}); got == nil || *got != *want {
		t.Errorf("sender of a Lead with no copied Workstream = %+v", got)
	}
}

// listedActions gives the action of each approval item of the ids by the id of the action, as the Inbox format of the Bun
// server program reads it.
func listedActions(t *testing.T, handler http.Handler, items ...int64) map[int64]PendingAction {
	t.Helper()
	actions := map[int64]PendingAction{}
	for _, item := range items {
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, "/internal/inbox/action", strings.NewReader(fmt.Sprintf(`{"id":%d}`, item))))
		if recorder.Code != http.StatusOK {
			t.Fatalf("status %d: %s", recorder.Code, recorder.Body)
		}
		var body struct {
			Action *PendingAction
		}
		if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if body.Action != nil {
			actions[body.Action.ID] = *body.Action
		}
	}
	return actions
}

func TestTheBriefOfAnUnknownActionGives404(t *testing.T) {
	mux, _ := testMux(t)

	recorder := httptest.NewRecorder()
	mux.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/actions/9/brief", nil))

	if recorder.Code != http.StatusNotFound {
		t.Errorf("status %d: %s", recorder.Code, recorder.Body)
	}
}

func TestAnActionGivesTheStoredOldTextAndCronOfItsRecurringTask(t *testing.T) {
	handler, db := testGoSocket(t)
	exec(t, db, `INSERT INTO inbox_items (id, kind, organization, repository, workstream_repository, workstream, issue, text, link, time) VALUES
		(1, 'approval', 'owner', 'owner/shop', 'owner/shop', 12, 0, '', '', '2026-10-04T10:00:00Z'),
		(2, 'approval', 'owner', 'owner/shop', 'owner/shop', 12, 0, '', '', '2026-10-04T10:00:01Z')`)
	exec(t, db, `INSERT INTO pending_actions (id, organization, repository, workstream, issue, role, tool, arguments, state, time, inbox_item, old_recurring_text, old_recurring_cron) VALUES
		(1, 'owner', 'owner/shop', 12, 0, 'lead', 'update_recurring_task', '{"id":3,"text":"New.","cron":"0 9 * * *"}', 'done', '2026-10-04T10:00:00Z', 1, 'Old.', '0 8 * * *'),
		(2, 'owner', 'owner/shop', 12, 0, 'lead', 'edit_workstream', '{"brief":"New.","reason":"Why."}', 'pending', '2026-10-04T10:00:01Z', 2, '', '')`)

	actions := listedActions(t, handler, 1, 2)

	if found := actions[1]; found.OldRecurringText != "Old." || found.OldRecurringCron != "0 8 * * *" {
		t.Errorf("found = %+v", found)
	}
	if found := actions[2]; found.OldRecurringText != "" || found.OldRecurringCron != "" {
		t.Errorf("found = %+v", found)
	}
}

func TestTheRecurringTaskOfAnUpdateOrDeleteActionIsTheTaskNow(t *testing.T) {
	mux, db := testMux(t)
	exec(t, db, `INSERT INTO inbox_items (id, kind, organization, repository, workstream_repository, workstream, issue, text, link, time) VALUES
		(1, 'approval', 'owner', 'owner/shop', 'owner/shop', 12, 0, '', '', '2026-10-04T10:00:00Z'),
		(2, 'approval', 'owner', 'owner/shop', 'owner/shop', 12, 0, '', '', '2026-10-04T10:00:01Z'),
		(3, 'approval', 'owner', 'owner/shop', 'owner/shop', 12, 0, '', '', '2026-10-04T10:00:02Z')`)
	exec(t, db, `INSERT INTO recurring_tasks (id, repository, workstream, cron, text, checked_at) VALUES
		(3, 'owner/shop', 12, '0 8 * * *', 'Check the plans.', '2026-10-04T10:00:00Z')`)
	exec(t, db, `INSERT INTO pending_actions (id, organization, repository, workstream, issue, role, tool, arguments, state, time, inbox_item) VALUES
		(1, 'owner', 'owner/shop', 12, 0, 'lead', 'update_recurring_task', '{"id":3,"text":"New.","cron":"0 9 * * *"}', 'pending', '2026-10-04T10:00:00Z', 1),
		(2, 'owner', 'owner/shop', 12, 0, 'lead', 'delete_recurring_task', '{"id":3}', 'pending', '2026-10-04T10:00:01Z', 2),
		(3, 'owner', 'owner/shop', 12, 0, 'lead', 'delete_recurring_task', '{"id":4}', 'pending', '2026-10-04T10:00:02Z', 3)`)

	for _, id := range []string{"1", "2"} {
		recorder := httptest.NewRecorder()
		mux.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/actions/"+id+"/recurring", nil))
		if recorder.Code != http.StatusOK {
			t.Fatalf("action %s: status %d: %s", id, recorder.Code, recorder.Body)
		}
		var body Envelope[ActionRecurring]
		if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if want := (ActionRecurring{Text: "Check the plans.", Cron: "0 8 * * *"}); body.Data != want {
			t.Errorf("action %s: data = %+v, want %+v", id, body.Data, want)
		}
	}
}

func TestTheRecurringTaskOfAnUnknownActionOrATaskThatDoesNotExistGives404AndOfAnActionOfAnotherToolGives409(t *testing.T) {
	mux, db := testMux(t)
	exec(t, db, `INSERT INTO inbox_items (id, kind, organization, repository, workstream_repository, workstream, issue, text, link, time) VALUES
		(1, 'approval', 'owner', 'owner/shop', 'owner/shop', 12, 0, '', '', '2026-10-04T10:00:00Z'),
		(2, 'approval', 'owner', 'owner/shop', 'owner/shop', 12, 0, '', '', '2026-10-04T10:00:01Z')`)
	exec(t, db, `INSERT INTO pending_actions (id, organization, repository, workstream, issue, role, tool, arguments, state, time, inbox_item) VALUES
		(1, 'owner', 'owner/shop', 12, 0, 'lead', 'delete_recurring_task', '{"id":4}', 'pending', '2026-10-04T10:00:00Z', 1),
		(2, 'owner', 'owner/shop', 12, 0, 'lead', 'edit_workstream', '{"brief":"New.","reason":"Why."}', 'pending', '2026-10-04T10:00:01Z', 2)`)

	for id, want := range map[string]int{"9": http.StatusNotFound, "1": http.StatusNotFound, "2": http.StatusConflict} {
		recorder := httptest.NewRecorder()
		mux.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/actions/"+id+"/recurring", nil))
		if recorder.Code != want {
			t.Errorf("action %s: status %d, want %d: %s", id, recorder.Code, want, recorder.Body)
		}
	}
}
