import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";

const Workstream = { repository: Schema.String, number: Schema.Int };

export const SetWorkstreamBrief = Schema.Struct({ ...Workstream, brief: Schema.String });

export const SetWorkstreamTitle = Schema.Struct({ ...Workstream, title: Schema.String });

export const ChangeWorkstreamLevel = Schema.Struct({
  ...Workstream,
  title: Schema.String,
  level: Schema.String,
  actor: Schema.String,
});

export const SetWorkstreamEvergreen = Schema.Struct({ ...Workstream, on: Schema.Boolean });

export class WorkstreamsApiGroup extends HttpApiGroup.make("workstreams").add(
  HttpApiEndpoint.post("setWorkstreamBrief", "/internal/workstreams/set-brief", {
    payload: SetWorkstreamBrief,
    success: Schema.Struct({ id: Schema.Int }),
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("setWorkstreamTitle", "/internal/workstreams/set-title", {
    payload: SetWorkstreamTitle,
    success: Schema.Struct({}),
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("changeWorkstreamLevel", "/internal/workstreams/change-level", {
    payload: ChangeWorkstreamLevel,
    success: Schema.Struct({}),
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("setWorkstreamEvergreen", "/internal/workstreams/set-evergreen", {
    payload: SetWorkstreamEvergreen,
    success: Schema.Struct({}),
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("recopyAfterRemoval", "/internal/workstreams/recopy-after-removal", {
    payload: Schema.Struct(Workstream),
    success: Schema.Struct({}),
    error: [DatabaseError, GitHubError, UnknownRepository],
  }),
) {}
