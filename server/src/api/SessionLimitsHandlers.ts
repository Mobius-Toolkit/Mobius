import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { SessionLimits } from "../SessionLimits.ts";
import { Api } from "./Api.ts";

export const SessionLimitsHandlers = HttpApiBuilder.group(
  Api,
  "sessionLimits",
  Effect.fn(function* (handlers) {
    const limits = yield* SessionLimits;

    return handlers
      .handle("beginLimitTurn", ({ payload }) => limits.begin(payload.session).pipe(Effect.as({})))
      .handle("endLimitTurn", ({ payload }) =>
        limits.end(payload.session, payload.authRequired, payload.retrying),
      )
      .handle("clearLimitTurn", ({ payload }) => limits.clear(payload.session).pipe(Effect.as({})))
      .handle("limitState", ({ payload }) =>
        Effect.all({
          resetHint: limits.resetHint(payload.session),
          subscription: limits.subscription(payload.session),
        }),
      );
  }),
);
