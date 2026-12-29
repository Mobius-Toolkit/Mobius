import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { TurnUsage } from "../TurnUsage.ts";
import { Api } from "./Api.ts";

export const TurnUsageHandlers = HttpApiBuilder.group(
  Api,
  "turnUsage",
  Effect.fn(function* (handlers) {
    const usage = yield* TurnUsage;

    return handlers
      .handle("continueUsage", ({ payload }) =>
        usage.continueSession(payload.from, payload.to).pipe(Effect.as({})),
      )
      .handle("forgetUsage", ({ payload }) => usage.forget(payload.session).pipe(Effect.as({})));
  }),
);
