import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

const bySession = Schema.Struct({ session: Schema.Int });

// resetHint is in milliseconds since the epoch, or 0.
export const LimitState = Schema.Struct({
  resetHint: Schema.Int,
  subscription: Schema.Boolean,
});

export class SessionLimitsApiGroup extends HttpApiGroup.make("sessionLimits").add(
  HttpApiEndpoint.post("limitState", "/internal/limits/state", {
    payload: bySession,
    success: LimitState,
  }),
) {}
