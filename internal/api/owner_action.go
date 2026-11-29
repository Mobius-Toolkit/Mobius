package api

import (
	"context"

	"github.com/gork-labs/gork/pkg/api"

	"github.com/Mobius-Toolkit/Mobius/internal/engine"
)

// register is the method of the Gork router that registers a route, for example r.Put.
type register func(path string, handler interface{}, opts ...api.Option)

// ActionEnvelope is the body of the success response of an action route that has data.
type ActionEnvelope[T any] struct {
	// Data is the payload of the response
	Data T `gork:"data"`
	// Record is the text of the Record line that the action added to the chats. It is empty when the action added no line
	Record string `gork:"record"`
}

// RecordBody is the body of the success response of an action route that has no data.
type RecordBody struct {
	// Record is the text of the Record line that the action added to the chats. It is empty when the action added no line
	Record string `gork:"record"`
}

type actionResponse[T any] struct {
	Body ActionEnvelope[T]
}

type recordResponse struct {
	Body RecordBody
}

// ownerAction registers a route for an action of the Owner that returns data. After the handler succeeds, the route
// adds the Record of the handler to the chats of the Record, and gives the Record text in the response. The operation
// keeps the operationId and the doc comment of the handler.
func ownerAction[Req, T any](e *engine.Engine, route register, path string, handler func(context.Context, Req) (T, engine.Record, error), opts ...api.Option) {
	route(path, func(ctx context.Context, req Req) (*actionResponse[T], error) {
		data, record, err := handler(ctx, req)
		if err != nil {
			return nil, err
		}
		e.AddRecord(ctx, record)
		return &actionResponse[T]{Body: ActionEnvelope[T]{Data: data, Record: record.Text}}, nil
	}, append(opts, api.WithNameOf(handler))...)
}

// ownerActionNoBody is ownerAction for a handler that returns no data.
func ownerActionNoBody[Req any](e *engine.Engine, route register, path string, handler func(context.Context, Req) (engine.Record, error), opts ...api.Option) {
	route(path, func(ctx context.Context, req Req) (*recordResponse, error) {
		record, err := handler(ctx, req)
		if err != nil {
			return nil, err
		}
		e.AddRecord(ctx, record)
		return &recordResponse{Body: RecordBody{Record: record.Text}}, nil
	}, append(opts, api.WithNameOf(handler))...)
}
