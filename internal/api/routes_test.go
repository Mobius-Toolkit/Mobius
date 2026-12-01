package api

import (
	"context"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/gork-labs/gork/pkg/adapters/stdlib"
	"github.com/gork-labs/gork/pkg/api"

	"github.com/Mobius-Toolkit/Mobius/internal/engine"
)

// recordExempt holds the routes that change state and need no Record: the login and the logout, the messages and the
// state of the chat of the Owner, the voice routes, and the routes that only start a GitHub or an OAuth flow.
var recordExempt = []string{
	"POST /api/login",
	"DELETE /api/devices/{id}",
	"POST /api/chat/messages",
	"POST /api/chat/stop",
	"POST /api/chat/seen",
	"POST /api/voice/transcriptions",
	"PUT /api/voice/language",
	"POST /api/voice/recordings",
	"POST /api/voice/recordings/{id}/chunks",
	"POST /api/voice/recordings/{id}/finish",
	"POST /api/github/manifest",
	"POST /api/organizations/{organization}/mcp-servers/{id}/oauth",
}

type plainResponse struct {
	Body Envelope[string]
}

func changesState(route *api.RouteInfo) bool {
	switch route.Method {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
		return true
	}
	return false
}

func givesRecord(response reflect.Type) bool {
	if response == nil {
		return false
	}
	if response.Kind() == reflect.Pointer {
		response = response.Elem()
	}
	body, ok := response.FieldByName("Body")
	return ok && (body.Type == reflect.TypeFor[RecordBody]() || strings.HasPrefix(body.Type.Name(), "ActionEnvelope["))
}

func routesWithoutRecord(routes []*api.RouteInfo, exempt []string) []string {
	var missing []string
	for _, route := range routes {
		name := route.Method + " " + route.Path
		if changesState(route) && !slices.Contains(exempt, name) && !givesRecord(route.ResponseType) {
			missing = append(missing, name)
		}
	}
	return missing
}

func TestEachRouteThatChangesStateGivesARecordOrIsExempt(t *testing.T) {
	routes := Routes(http.NewServeMux(), nil, nil, nil, nil, nil, "").GetRegistry().GetRoutes()

	if missing := routesWithoutRecord(routes, recordExempt); len(missing) != 0 {
		t.Errorf("routes that change state and give no Record: %q", missing)
	}
	for _, name := range recordExempt {
		if !slices.ContainsFunc(routes, func(route *api.RouteInfo) bool { return route.Method+" "+route.Path == name }) {
			t.Errorf("the exempt route %s is not a route", name)
		}
	}
}

func TestTheRouteTestFailsForARouteThatChangesStateWithAPlainRouterCall(t *testing.T) {
	type request struct{}
	e := recordEngine(t)
	router := stdlib.NewRouter(http.NewServeMux())
	plain := func(context.Context, request) error { return nil }
	withData := func(context.Context, request) (string, engine.Record, error) { return "", engine.Record{}, nil }
	withoutData := func(context.Context, request) (engine.Record, error) { return engine.Record{}, nil }
	router.Post("/plain", plain)
	router.Put("/plain-data", func(context.Context, request) (*plainResponse, error) { return nil, nil })
	ownerAction(e, router.Post, "/data", withData)
	ownerActionNoBody(e, router.Delete, "/no-data", withoutData)
	router.Get("/read", plain)
	router.Post("/exempt", plain)

	got := routesWithoutRecord(router.GetRegistry().GetRoutes(), []string{"POST /exempt"})

	if want := []string{"POST /plain", "PUT /plain-data"}; !slices.Equal(got, want) {
		t.Errorf("routes without a Record = %q, want %q", got, want)
	}
}
