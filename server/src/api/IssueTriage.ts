import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";

const done = Schema.Struct({});

// at is the time of the label event, and it is empty when the text of the issue is the current text.
export const SetTriage = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  triage: Schema.Boolean,
  at: Schema.optional(Schema.String),
});

export const AddTriageRows = Schema.Struct({ repository: Schema.String });

export const HasTriageState = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  labeled: Schema.Boolean,
});

export class IssueTriageApiGroup extends HttpApiGroup.make("issueTriage").add(
  HttpApiEndpoint.post("setTriage", "/internal/issues/set-triage", {
    payload: SetTriage,
    success: Schema.Struct({ changed: Schema.Boolean }),
    error: [GitHubError, UnknownRepository, DatabaseError],
  }),
  HttpApiEndpoint.post("addTriageRows", "/internal/issues/add-triage-rows", {
    payload: AddTriageRows,
    success: done,
    error: [GitHubError, UnknownRepository, DatabaseError],
  }),
  HttpApiEndpoint.post("hasTriageState", "/internal/issues/has-triage-state", {
    payload: HasTriageState,
    success: Schema.Struct({ triage: Schema.Boolean }),
    error: DatabaseError,
  }),
) {}
