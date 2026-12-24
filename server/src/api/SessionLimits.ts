import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

const bySession = Schema.Struct({ session: Schema.Int });
const done = Schema.Struct({});

// retrying tells that a retry keeps the turn open. authRequired tells that the prompt failed with the error
// "Authentication required" of Claude Code. The answer has the state of the turn before it ends.
export const EndLimitTurn = Schema.Struct({
  session: Schema.Int,
  authRequired: Schema.Boolean,
  retrying: Schema.Boolean,
});

export const LimitTurn = Schema.Struct({
  limited: Schema.Boolean,
  limitText: Schema.String,
  subscription: Schema.Boolean,
});

// resetHint is in milliseconds since the epoch, or 0.
export const LimitState = Schema.Struct({
  resetHint: Schema.Int,
  subscription: Schema.Boolean,
});

export class SessionLimitsApiGroup extends HttpApiGroup.make("sessionLimits").add(
  HttpApiEndpoint.post("beginLimitTurn", "/internal/limits/begin", {
    payload: bySession,
    success: done,
  }),
  HttpApiEndpoint.post("endLimitTurn", "/internal/limits/end", {
    payload: EndLimitTurn,
    success: LimitTurn,
  }),
  HttpApiEndpoint.post("clearLimitTurn", "/internal/limits/clear", {
    payload: bySession,
    success: done,
  }),
  HttpApiEndpoint.post("limitState", "/internal/limits/state", {
    payload: bySession,
    success: LimitState,
  }),
) {}
