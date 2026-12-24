import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";

// The session is the id of the sessions row. The fields of the row are the data of the session spec and of its Role binding.
export const UsageSubject = Schema.Struct({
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

export const UsageSessionId = Schema.Struct({ session: Schema.Int });

// turn tells that a turn runs. update is the params of a usage_update notification.
export const UsageUpdate = Schema.Struct({
  session: Schema.Int,
  harness: Schema.String,
  turn: Schema.Boolean,
  update: Schema.Json,
});

// acpSession is the id of the ACP session, or an empty text when the Harness did not start. dir is the working directory of the
// agent. failed tells that the prompt ended with an error. usage and meta are the fields of the result of session/prompt.
export const UsageTurnEnd = Schema.Struct({
  session: Schema.Int,
  subject: UsageSubject,
  acpSession: Schema.String,
  dir: Schema.String,
  stopReason: Schema.String,
  failed: Schema.Boolean,
  usage: Schema.optional(Schema.Json),
  meta: Schema.optional(Schema.Json),
});

// keep tells that a later round continues the session, so the state of its usage stays.
export const UsageEnd = Schema.Struct({
  session: Schema.Int,
  subject: UsageSubject,
  keep: Schema.Boolean,
});

export const UsageContinue = Schema.Struct({ from: Schema.Int, to: Schema.Int });

const done = Schema.Struct({});

export class TurnUsageApiGroup extends HttpApiGroup.make("turnUsage").add(
  HttpApiEndpoint.post("startUsageTurn", "/internal/usage/turn-start", {
    payload: UsageSessionId,
    success: done,
  }),
  HttpApiEndpoint.post("readUsageUpdate", "/internal/usage/update", {
    payload: UsageUpdate,
    success: done,
  }),
  HttpApiEndpoint.post("endUsageTurn", "/internal/usage/turn-end", {
    payload: UsageTurnEnd,
    success: done,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("endUsageSession", "/internal/usage/end", {
    payload: UsageEnd,
    success: done,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("continueUsage", "/internal/usage/continue", {
    payload: UsageContinue,
    success: done,
  }),
  HttpApiEndpoint.post("forgetUsage", "/internal/usage/forget", {
    payload: UsageSessionId,
    success: done,
  }),
) {}
