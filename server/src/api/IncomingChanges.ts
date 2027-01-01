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

export class IncomingChangesApiGroup extends HttpApiGroup.make("incomingChanges")
  .add(
    HttpApiEndpoint.post("applyStart", "/internal/incoming/apply-start", {
      payload: Schema.Struct({
        repository: Schema.String,
        change: StartChange,
        trusted: Schema.Boolean,
      }),
      success: Schema.Struct({ started: Schema.Boolean }),
      error: [DatabaseError, GitHubError, UnknownRepository],
    }),
  )
  .add(
    HttpApiEndpoint.post("applyTriage", "/internal/incoming/apply-triage", {
      payload: Schema.Struct({
        repository: Schema.String,
        change: TriageChange,
        trusted: Schema.Boolean,
      }),
      success: Schema.Struct({}),
      error: [DatabaseError, GitHubError, UnknownRepository],
    }),
  ) {}
