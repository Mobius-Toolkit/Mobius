import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";

// The values of group are the values of the session of the step. task is 0 when the step has no task. effort is empty
// when the binding has none.
export const StepGroup = Schema.Struct({
  task: Schema.Int,
  issue: Schema.NullOr(Schema.Int),
  workstream: Schema.Int,
  organization: Schema.String,
  repository: Schema.String,
  role: Schema.String,
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.String,
});

// result is empty after success.
export const AddStep = Schema.Struct({
  kind: Schema.String,
  session: Schema.Int,
  ...StepGroup.fields,
  startedAt: Schema.String,
  endedAt: Schema.String,
  attempt: Schema.NullOr(Schema.Int),
  result: Schema.String,
});

export class StepsApiGroup extends HttpApiGroup.make("steps").add(
  HttpApiEndpoint.post("addStep", "/internal/steps", {
    payload: AddStep,
    success: Schema.Struct({}),
    error: DatabaseError,
  }),
) {}
