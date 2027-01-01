import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { IncomingChanges } from "../IncomingChanges.ts";
import { Api } from "./Api.ts";

export const IncomingChangesHandlers = HttpApiBuilder.group(
  Api,
  "incomingChanges",
  Effect.fn(function* (handlers) {
    const changes = yield* IncomingChanges;

    return handlers
      .handle("applyStart", ({ payload }) =>
        changes.applyStart(payload.repository, payload.change, payload.trusted).pipe(
          Effect.catchTag("GoSocketError", Effect.die),
          Effect.map((started) => ({ started })),
        ),
      )
      .handle("applyTriage", ({ payload }) =>
        changes
          .applyTriage(payload.repository, payload.change, payload.trusted)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("applyWorkstream", ({ payload }) =>
        changes
          .applyWorkstream(payload.repository, payload.change, payload.trusted)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("applySetting", ({ payload }) =>
        changes
          .applySetting(payload.repository, payload.change, payload.trusted)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("applyReopen", ({ payload }) =>
        changes
          .applyReopen(payload.repository, payload.change, payload.trusted)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      );
  }),
);
