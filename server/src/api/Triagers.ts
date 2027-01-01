import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";

export const TriagerIssue = Schema.Struct({ repository: Schema.String, number: Schema.Int });

export const TriagerRepository = Schema.Struct({ repository: Schema.String });

export const TriagingIssue = Schema.Struct({
  ...TriagerIssue.fields,
  state: Schema.String,
  labels: Schema.Array(Schema.String),
});

const errors = [GitHubError, UnknownRepository, DatabaseError];

// The Triager of an open issue in no Workstream with the triage state. A turn stays in the table triager_turns until it
// ends, so a restart of Mobius starts it again.
export class TriagersApiGroup extends HttpApiGroup.make("triagers")
  .add(
    HttpApiEndpoint.post("restartTriager", "/internal/triagers/restart", {
      payload: TriagerIssue,
      success: Schema.Struct({}),
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("stopTriager", "/internal/triagers/stop", {
      payload: TriagerIssue,
      success: Schema.Struct({}),
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("addTriagerTurn", "/internal/triagers/add-turn", {
      payload: TriagerIssue,
      success: Schema.Struct({}),
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("triaging", "/internal/triagers/triaging", {
      payload: TriagingIssue,
      success: Schema.Struct({ triaging: Schema.Boolean }),
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("startHeldTriagers", "/internal/triagers/start-held", {
      payload: TriagerRepository,
      success: Schema.Struct({}),
      error: errors,
    }),
  ) {}
