import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";

const done = Schema.Struct({});

// task is 0 for each stop notice of the repository.
export const StopNoticesRequest = Schema.Struct({ repository: Schema.String, task: Schema.Int });

export const MissingWorkstreamsRequest = Schema.Struct({
  organizations: Schema.Array(Schema.String),
  onlyChanged: Schema.Boolean,
});

export const MissingWorkstreamDismissal = Schema.Struct({
  organization: Schema.String,
  kind: Schema.String,
});

export const OpenRequestsRequest = Schema.Struct({
  organization: Schema.String,
  repository: Schema.String,
  workstream: Schema.Int,
});

export const Caller = Schema.Struct({
  lead: Schema.Boolean,
  organization: Schema.String,
  repository: Schema.String,
  workstream: Schema.Int,
});

// text is the answer of the tool. refused is the refusal text, or an empty text.
export const Withdrawn = Schema.Struct({ text: Schema.String, refused: Schema.String });

export const WithdrawRequest = Schema.Struct({ ...Caller.fields, id: Schema.Int });

export const AskRequest = Schema.Struct({
  organization: Schema.String,
  text: Schema.String,
  questions: Schema.Array(
    Schema.Struct({
      text: Schema.String,
      multiple: Schema.Boolean,
      options: Schema.Array(Schema.Struct({ title: Schema.String, details: Schema.String })),
    }),
  ),
});

export class NoticesApiGroup extends HttpApiGroup.make("notices").add(
  HttpApiEndpoint.post("sendStopNotices", "/internal/stop-notices/send", {
    payload: StopNoticesRequest,
    success: done,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("syncMissingWorkstreams", "/internal/missing-workstreams/sync", {
    payload: MissingWorkstreamsRequest,
    success: done,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("dismissMissingWorkstream", "/internal/missing-workstreams/dismissal", {
    payload: MissingWorkstreamDismissal,
    success: done,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("openRequests", "/internal/open-requests", {
    payload: OpenRequestsRequest,
    success: Schema.Struct({ section: Schema.String }),
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("withdraw", "/internal/withdraw", {
    payload: WithdrawRequest,
    success: Withdrawn,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("coordinatorAsk", "/internal/coordinator-ask", {
    payload: AskRequest,
    success: Withdrawn,
    error: DatabaseError,
  }),
) {}
