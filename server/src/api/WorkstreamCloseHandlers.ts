import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { WorkstreamClose } from "../WorkstreamClose.ts";
import { Api } from "./Api.ts";

export const WorkstreamCloseHandlers = HttpApiBuilder.group(
  Api,
  "workstreamClose",
  Effect.fn(function* (handlers) {
    const close = yield* WorkstreamClose;

    return handlers
      .handle("retryWorkstreamCloses", ({ payload }) =>
        close
          .retryCloses(payload.repository)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("completeWorkstream", ({ payload }) =>
        close.complete(payload.repository, payload.number).pipe(
          Effect.map((title) => ({ title, refused: "" })),
          Effect.catchTag("WorkstreamRefused", (error) =>
            Effect.succeed({ title: "", refused: error.message }),
          ),
          Effect.catchTag("GoSocketError", Effect.die),
        ),
      )
      .handle("closeWorkstreamWontDo", ({ payload }) =>
        close.closeWontDo(payload.repository, payload.number).pipe(
          Effect.map((title) => ({ title, refused: "" })),
          Effect.catchTag("WorkstreamRefused", (error) =>
            Effect.succeed({ title: "", refused: error.message }),
          ),
          Effect.catchTag("GoSocketError", Effect.die),
        ),
      )
      .handle("workstreamClosure", ({ payload }) =>
        close.closure(payload.repository, payload.number).pipe(
          Effect.map((items) => ({ items, refused: "" })),
          Effect.catchTag("WorkstreamRefused", (error) =>
            Effect.succeed({ items: [], refused: error.message }),
          ),
          Effect.catchTag("GoSocketError", Effect.die),
        ),
      )
      .handle("closingWorkstreams", () =>
        close.closing.pipe(Effect.map((workstreams) => ({ workstreams }))),
      );
  }),
);
