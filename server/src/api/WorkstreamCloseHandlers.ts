import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { WorkstreamClose } from "../WorkstreamClose.ts";
import { Api } from "./Api.ts";

export const WorkstreamCloseHandlers = HttpApiBuilder.group(
  Api,
  "workstreamClose",
  Effect.fn(function* (handlers) {
    const close = yield* WorkstreamClose;

    return handlers.handle("retryWorkstreamCloses", ({ payload }) =>
      close
        .retryCloses(payload.repository)
        .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
    );
  }),
);
