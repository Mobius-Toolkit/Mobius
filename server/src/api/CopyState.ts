import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";

export const ChangeCopiedLabels = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  add: Schema.Array(Schema.String),
  remove: Schema.Array(Schema.String),
});

export const CopiedRepository = Schema.Struct({ repository: Schema.String });

export const ForgetCopies = Schema.Struct({ repositories: Schema.Array(Schema.String) });

export const UpdateCopiedIssue = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  author: Schema.String,
  labels: Schema.Array(Schema.String),
  labelChanges: Schema.Int,
});

export const CopiedWorkstreamOf = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  repositoryUrl: Schema.String,
});

export class CopyStateApiGroup extends HttpApiGroup.make("copyState").add(
  HttpApiEndpoint.post("changeCopiedLabels", "/internal/copy/change-labels", {
    payload: ChangeCopiedLabels,
    success: Schema.Struct({}),
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("isCopied", "/internal/copy/is-copied", {
    payload: CopiedRepository,
    success: Schema.Struct({ copied: Schema.Boolean }),
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("breakCopy", "/internal/copy/break", {
    payload: CopiedRepository,
    success: Schema.Struct({}),
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("forgetCopies", "/internal/copy/forget", {
    payload: ForgetCopies,
    success: Schema.Struct({}),
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("updateCopiedIssue", "/internal/copy/update-issue", {
    payload: UpdateCopiedIssue,
    success: Schema.Struct({ changed: Schema.Boolean }),
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("copiedWorkstreamOf", "/internal/copy/workstream-of", {
    payload: CopiedWorkstreamOf,
    success: Schema.Struct({ workstream: Schema.Int, known: Schema.Boolean }),
    error: DatabaseError,
  }),
) {}
