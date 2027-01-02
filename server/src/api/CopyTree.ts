import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";

export const CopiedWorkstreamIssue = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
  labels: Schema.Array(Schema.String),
});

export class CopyTreeApiGroup extends HttpApiGroup.make("copyTree").add(
  HttpApiEndpoint.post("sync", "/internal/copy-tree/sync", {
    payload: Schema.Struct({
      repository: Schema.String,
      mode: Schema.Literals(["first", "refresh", "rebuild"]),
      hasTree: Schema.Boolean,
      broken: Schema.Boolean,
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
      reason: Schema.String,
      stateChange: Schema.Boolean,
      at: Schema.String,
    }),
    success: Schema.Struct({
      closed: Schema.Boolean,
      recurring: Schema.Array(Schema.Int),
      changeId: Schema.Int,
      creator: Schema.Int,
      message: Schema.Int,
    }),
    error: [DatabaseError],
  }),
  HttpApiEndpoint.post("removeClosedTree", "/internal/copy-tree/remove-closed-tree", {
    payload: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
    success: Schema.Struct({}),
    error: [DatabaseError],
  }),
  HttpApiEndpoint.post("reopen", "/internal/copy-tree/reopen", {
    payload: Schema.Struct({
      repository: Schema.String,
      issue: CopiedWorkstreamIssue,
      copy: Schema.Boolean,
    }),
    success: Schema.Struct({
      reopened: Schema.Boolean,
      changeId: Schema.Int,
      copyFailed: Schema.Boolean,
    }),
    error: [DatabaseError, UnknownRepository],
  }),
  HttpApiEndpoint.post("add", "/internal/copy-tree/add", {
    payload: Schema.Struct({
      repository: Schema.String,
      issue: CopiedWorkstreamIssue,
      copy: Schema.Boolean,
    }),
    success: Schema.Struct({ added: Schema.Boolean, copyFailed: Schema.Boolean }),
    error: [DatabaseError, UnknownRepository],
  }),
  HttpApiEndpoint.post("remove", "/internal/copy-tree/remove", {
    payload: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
    success: Schema.Struct({ deleted: Schema.Boolean, recurring: Schema.Array(Schema.Int) }),
    error: [DatabaseError],
  }),
) {}
