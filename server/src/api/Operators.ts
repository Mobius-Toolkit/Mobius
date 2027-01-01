import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { ResearcherSettings } from "./Researchers.ts";
import { SessionFailed } from "./Sessions.ts";

// The Lead that starts the Operator: its Workstream and its session row.
export const OperatorCaller = Schema.Struct({
  organization: Schema.String,
  repository: Schema.String,
  workstream: Schema.Int,
  parent: Schema.Int,
});

// directory is the prompt section of the recurring task, or empty.
export const StartOperator = Schema.Struct({
  caller: OperatorCaller,
  text: Schema.String,
  directory: Schema.String,
  settings: ResearcherSettings,
});

// refused tells that the drain is sealed, so no session was added.
export const StartedOperator = Schema.Struct({ refused: Schema.Boolean, id: Schema.Int });

const Workstream = Schema.Struct({ repository: Schema.String, workstream: Schema.Int });

export const OperatorMessage = Schema.Struct({
  ...Workstream.fields,
  id: Schema.Int,
  text: Schema.String,
});

const errors = [SessionFailed, DatabaseError];

// An Operator is open from its start until it gives its report or stops. found tells that such an Operator of the
// Workstream was open.
export class OperatorsApiGroup extends HttpApiGroup.make("operators")
  .add(
    HttpApiEndpoint.post("startOperator", "/internal/operators/start", {
      payload: StartOperator,
      success: StartedOperator,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("stopWorkstreamOperators", "/internal/operators/stop-workstream", {
      payload: Workstream,
      success: Schema.Struct({}),
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("messageOperator", "/internal/operators/message", {
      payload: OperatorMessage,
      success: Schema.Struct({ found: Schema.Boolean }),
      error: errors,
    }),
  ) {}
