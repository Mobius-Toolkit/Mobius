import { Schema } from "effect";
import { Id } from "./Agents.ts";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { StepGroup } from "./Steps.ts";
import { errorBody } from "./Wire.ts";

export class CheckFailed extends Schema.TaggedError<CheckFailed>()("CheckFailed", {
  error: Schema.String,
}) {}
export const CheckFailedBody = errorBody("CheckFailed", CheckFailed, 502);

export class CheckNotWaiting extends Schema.TaggedError<CheckNotWaiting>()("CheckNotWaiting", {
  error: Schema.String,
}) {}
export const CheckNotWaitingBody = errorBody("CheckNotWaiting", CheckNotWaiting, 409);

// event is the Lead event that a long wait for a low load adds: name and link name the task issue.
export const CheckEvent = Schema.Struct({
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
  repository: Schema.String,
  issue: Schema.Int,
  name: Schema.String,
  link: Schema.Struct({
    text: Schema.String,
    kind: Schema.String,
    repository: Schema.String,
    number: Schema.Int,
    name: Schema.String,
  }),
});

// group has the values of the session for its step rows. ciFix tells that the task is a CI fix task, whose check starts
// before each other check. timeoutMillis is the time that the script can run, and maxChecks is the number of the checks
// that run at the same time. attempt is the fix attempt of a check step, or null.
export const CheckRequest = Schema.Struct({
  session: Schema.Int,
  kind: Schema.Literals(["init", "check"]),
  dir: Schema.String,
  attempt: Schema.NullOr(Schema.Int),
  group: StepGroup,
  ciFix: Schema.Boolean,
  timeoutMillis: Schema.Int,
  maxChecks: Schema.Int,
  dataDir: Schema.String,
  agentsAddr: Schema.String,
  event: CheckEvent,
});

// output is the output of the script with stdout and stderr in the order of the writes. A check that does not end in the
// timeout fails, and timedOut is true.
export const CheckAnswer = Schema.Struct({
  passed: Schema.Boolean,
  timedOut: Schema.Boolean,
  output: Schema.String,
});

export class ChecksApiGroup extends HttpApiGroup.make("checks").add(
  HttpApiEndpoint.post("runCheck", "/internal/check", {
    payload: CheckRequest,
    success: CheckAnswer,
    error: [CheckFailedBody, DatabaseError],
  }),
) {}

export class StartCheckApiGroup extends HttpApiGroup.make("startCheck").add(
  HttpApiEndpoint.post("startCheck", "/api/agents/:id/start-check", {
    params: { id: Id },
    success: Schema.Struct({ record: Schema.String }),
    error: [CheckNotWaitingBody, CheckFailedBody, DatabaseError],
  }),
) {}
