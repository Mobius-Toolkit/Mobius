import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";

export const StartChange = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  change: Schema.String,
  actor: Schema.String,
  metadata: Schema.String,
});

// id is the id of the issue event of the change.
export const TriageChange = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  change: Schema.String,
  actor: Schema.String,
  id: Schema.Int,
  metadata: Schema.String,
});

export const FieldChange = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  field: Schema.String,
  change: Schema.String,
  actor: Schema.String,
  metadata: Schema.String,
});

export const PendingChanges = Schema.Struct({
  repository: Schema.String,
  target: Schema.String,
});

export const EnteredIssues = Schema.Struct({
  entered: Schema.Array(Schema.Struct({ repository: Schema.String, number: Schema.Int })),
});

export class IncomingChangesApiGroup extends HttpApiGroup.make("incomingChanges").add(
  HttpApiEndpoint.post("applyPending", "/internal/incoming/apply", {
    payload: PendingChanges,
    success: EnteredIssues,
    error: [DatabaseError, GitHubError, UnknownRepository],
  }),
) {}
