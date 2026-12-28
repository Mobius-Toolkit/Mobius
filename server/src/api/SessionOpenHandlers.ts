import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { SessionOpen } from "../SessionOpen.ts";
import { Api } from "./Api.ts";

export const SessionOpenHandlers = HttpApiBuilder.group(
  Api,
  "sessionOpen",
  Effect.fn(function* (handlers) {
    const sessions = yield* SessionOpen;

    return handlers
      .handle("addSession", ({ payload }) => sessions.add(payload))
      .handle("waitSlot", ({ params, payload }) => sessions.waitSlot(Number(params.id), payload))
      .handle("countSession", ({ params, payload }) =>
        sessions
          .count(Number(params.id), payload.mode)
          .pipe(Effect.map((counted) => ({ counted }))),
      )
      .handle("uncountedSessions", () =>
        sessions.uncounted.pipe(Effect.map((list) => ({ sessions: list }))),
      )
      .handle("openSession", ({ params, payload }) => sessions.open(Number(params.id), payload));
  }),
);
