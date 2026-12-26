import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { SessionEnd } from "../SessionEnd.ts";
import { Api } from "./Api.ts";

export const SessionEndHandlers = HttpApiBuilder.group(
  Api,
  "sessionEnd",
  Effect.fn(function* (handlers) {
    const sessionEnd = yield* SessionEnd;

    return handlers
      .handle("endSession", ({ params, payload }) =>
        sessionEnd.end(params.id, payload).pipe(Effect.as({})),
      )
      .handle("failSession", ({ params, payload }) =>
        sessionEnd.fail(params.id, payload).pipe(Effect.as({})),
      );
  }),
);
