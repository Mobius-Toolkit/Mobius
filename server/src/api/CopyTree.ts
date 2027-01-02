import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";

export class CopyTreeApiGroup extends HttpApiGroup.make("copyTree").add(
  HttpApiEndpoint.post("sync", "/internal/copy-tree/sync", {
    payload: Schema.Struct({
      repository: Schema.String,
    }),
    success: Schema.Struct({ changed: Schema.Boolean }),
    error: [DatabaseError, GitHubError, UnknownRepository],
  }),
  HttpApiEndpoint.post("copySubtree", "/internal/copy-tree/copy-subtree", {
    payload: Schema.Struct({
      workstreamRepository: Schema.String,
      workstream: Schema.Int,
      rootRepository: Schema.String,
      root: Schema.Int,
    }),
    success: Schema.Struct({}),
    error: [DatabaseError, GitHubError, UnknownRepository],
  }),
  HttpApiEndpoint.post("closeRow", "/internal/copy-tree/close-row", {
    payload: Schema.Struct({
      repository: Schema.String,
      number: Schema.Int,
      stateChange: Schema.Boolean,
    }),
    success: Schema.Struct({
      closed: Schema.Boolean,
      recurring: Schema.Array(Schema.Int),
      changeId: Schema.Int,
      creator: Schema.Int,
      title: Schema.String,
    }),
    error: [DatabaseError],
  }),
  HttpApiEndpoint.post("removeClosedTree", "/internal/copy-tree/remove-closed-tree", {
    payload: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
    success: Schema.Struct({}),
    error: [DatabaseError],
  }),
) {}
