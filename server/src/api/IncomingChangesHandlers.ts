import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { IncomingChanges } from "../IncomingChanges.ts";
import { Api } from "./Api.ts";

export const IncomingChangesHandlers = HttpApiBuilder.group(
  Api,
  "incomingChanges",
  Effect.fn(function* (handlers) {
    const changes = yield* IncomingChanges;

    return handlers.handle("applyPending", ({ payload }) =>
      changes.applyPending(payload.repository, payload.target).pipe(
        Effect.catchTag("GoSocketError", Effect.die),
        Effect.map((entered) => ({ entered })),
      ),
    );
  }),
);
