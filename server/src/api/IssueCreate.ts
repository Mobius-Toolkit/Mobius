import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";

export const CopiedIssue = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  title: Schema.String,
  body: Schema.String,
  state: Schema.String,
  author: Schema.String,
  githubId: Schema.Int,
  labels: Schema.Array(Schema.String),
});

// id is the row of an issue that exists. An id of 0 means that the row does not exist: issue then holds the issue that
// Bun copies into a row.
export const IssueToLink = Schema.Struct({
  id: Schema.Int,
  issue: Schema.optional(CopiedIssue),
});

export const RecordKind = Schema.Literals([
  "ci_break",
  "ci_failure",
  "check_timeout",
  "init_failure",
]);

// A record stores the row of the new issue in its row of kind. body has no link to the Lead chat.
export const AddToCreate = Schema.Struct({
  repository: Schema.String,
  author: Schema.String,
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
  title: Schema.String,
  body: Schema.String,
  mark: Schema.String,
  parent: Schema.optional(IssueToLink),
  blockers: Schema.Array(IssueToLink),
  labels: Schema.Array(Schema.String),
  setting: Schema.optional(
    Schema.Struct({ harness: Schema.String, model: Schema.String, effort: Schema.String }),
  ),
  curator: Schema.Boolean,
  start: Schema.Boolean,
  record: Schema.optional(Schema.Struct({ kind: RecordKind, id: Schema.Int })),
});

// body is the body of the issue with its chat link and its mark. change is the id of the create change, and issue is the
// id of its row.
export const SendCreate = Schema.Struct({
  repository: Schema.String,
  issue: Schema.Int,
  change: Schema.Int,
  body: Schema.String,
});

// waiting means that the change stays pending. dropped means that GitHub refused the create and the row is gone. number
// is the number of the issue, and 0 when the status is not sent. record is true when the issue is the
// issue of a record of Mobius.
export const SendCreateAnswer = Schema.Struct({
  status: Schema.Literals(["sent", "waiting", "dropped"]),
  number: Schema.Int,
  record: Schema.Boolean,
});

// issue is the row of the issue with a number, and change is the id of its parent change. waiting means that the change
// stays pending. Else the change is sent or refused.
export const SendParent = Schema.Struct({
  repository: Schema.String,
  issue: Schema.Int,
  change: Schema.Int,
});

export class IssueCreateApiGroup extends HttpApiGroup.make("issueCreate").add(
  HttpApiEndpoint.post("addToCreate", "/internal/issues/add-to-create", {
    payload: AddToCreate,
    success: Schema.Struct({ issueId: Schema.Int, createId: Schema.Int }),
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("sendCreate", "/internal/issues/send-create", {
    payload: SendCreate,
    success: SendCreateAnswer,
    error: [GitHubError, UnknownRepository, DatabaseError],
  }),
  HttpApiEndpoint.post("sendParent", "/internal/issues/send-parent", {
    payload: SendParent,
    success: Schema.Struct({ waiting: Schema.Boolean }),
    error: [UnknownRepository, DatabaseError],
  }),
) {}
