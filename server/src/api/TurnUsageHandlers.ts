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
      .handle("startUsageTurn", ({ payload }) =>
        usage.startTurn(payload.session).pipe(Effect.as({})),
      )
      .handle("readUsageUpdate", ({ payload }) => usage.update(payload).pipe(Effect.as({})))
      .handle("endUsageTurn", ({ payload }) => usage.endTurn(payload).pipe(Effect.as({})))
      .handle("endUsageSession", ({ payload }) => usage.end(payload).pipe(Effect.as({})))
      .handle("continueUsage", ({ payload }) =>
        usage.continueSession(payload.from, payload.to).pipe(Effect.as({})),
      )
      .handle("forgetUsage", ({ payload }) => usage.forget(payload.session).pipe(Effect.as({})));
  }),
);
