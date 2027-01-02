import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";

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

const errors = [DatabaseError, GitHubError, UnknownRepository];

export class WorkstreamCloseApiGroup extends HttpApiGroup.make("workstreamClose").add(
  HttpApiEndpoint.post("retryWorkstreamCloses", "/internal/workstream-close/retry", {
    payload: Schema.Struct({ repository: Schema.String }),
    success: Schema.Struct({}),
    error: errors,
  }),
) {}
