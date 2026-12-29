import { Effect, Option } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { KeptSessions } from "../KeptSessions.ts";
import { Api } from "./Api.ts";

export const KeptHandlers = HttpApiBuilder.group(
  Api,
  "kept",
  Effect.fn(function* (handlers) {
    const kept = yield* KeptSessions;

    return handlers
      .handle("keepSession", ({ payload }) => kept.keep(payload).pipe(Effect.as({})))
      .handle("takeKept", ({ payload }) =>
        kept
          .take(payload.task, payload.binding, payload.now)
          .pipe(Effect.map((taken) => ({ kept: Option.getOrNull(taken) }))),
      )
      .handle("closeKept", ({ payload }) => kept.close(payload.task).pipe(Effect.as({})))
      .handle("keptBinding", ({ payload }) =>
        kept
          .binding(payload.task)
          .pipe(Effect.map((binding) => ({ binding: Option.getOrNull(binding) }))),
      )
      .handle("closeStaleKept", ({ payload }) =>
        kept.closeStale(payload.bindings).pipe(Effect.as({})),
      )
      .handle("closeKeptSessions", () => kept.closeAll.pipe(Effect.as({})))
      .handle("expireKept", ({ payload }) => kept.expire(payload.now).pipe(Effect.as({})));
  }),
);
