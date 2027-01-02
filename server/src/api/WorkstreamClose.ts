import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";

const Workstream = Schema.Struct({ repository: Schema.String, number: Schema.Int });

export class WorkstreamRefused extends Schema.TaggedError<WorkstreamRefused>()(
  "WorkstreamRefused",
  { message: Schema.String },
) {}

export const ClosureItem = Schema.Struct({
  pullRequest: Schema.Boolean,
  repository: Schema.String,
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
});

// refused is the refusal text, or an empty text.
const Closed = Schema.Struct({ title: Schema.String, refused: Schema.String });

const errors = [DatabaseError, GitHubError, UnknownRepository];

export class WorkstreamCloseApiGroup extends HttpApiGroup.make("workstreamClose").add(
  HttpApiEndpoint.post("retryWorkstreamCloses", "/internal/workstream-close/retry", {
    payload: Schema.Struct({ repository: Schema.String }),
    success: Schema.Struct({}),
    error: errors,
  }),
  HttpApiEndpoint.post("completeWorkstream", "/internal/workstream-close/complete", {
    payload: Workstream,
    success: Closed,
    error: errors,
  }),
  HttpApiEndpoint.post("closeWorkstreamWontDo", "/internal/workstream-close/wont-do", {
    payload: Workstream,
    success: Closed,
    error: errors,
  }),
  HttpApiEndpoint.post("workstreamClosure", "/internal/workstream-close/closure", {
    payload: Workstream,
    success: Schema.Struct({ items: Schema.Array(ClosureItem), refused: Schema.String }),
    error: errors,
  }),
  HttpApiEndpoint.post("closingWorkstreams", "/internal/workstream-close/closing", {
    success: Schema.Struct({ workstreams: Schema.Array(Workstream) }),
  }),
) {}
