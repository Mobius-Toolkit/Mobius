import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Drain } from "../Drain.ts";
import { Api } from "./Api.ts";

export const DrainHandlers = HttpApiBuilder.group(
  Api,
  "drain",
  Effect.fn(function* (handlers) {
    const drain = yield* Drain;

    return handlers
      .handle("track", ({ payload }) =>
        drain.track(payload.role).pipe(Effect.map((counted) => ({ counted }))),
      )
      .handle("tryTrack", ({ payload }) =>
        drain.tryTrack(payload.role).pipe(Effect.map((counted) => ({ counted }))),
      )
      .handle("untrack", ({ payload }) =>
        drain.untrack(payload.id, payload.uncounted ?? false).pipe(Effect.as({})),
      );
  }),
);
