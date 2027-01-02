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
      .handle("closeUncopiedSubIssues", ({ payload }) =>
        close
          .closeUncopiedSubIssues(payload.repository, payload.number)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("closeWorkstream", ({ payload }) =>
        close
          .closeWorkstream(payload.repository, payload.number)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("closeTreeIssue", ({ payload }) =>
        close
          .closeTreeIssue(payload.repository, payload.number, payload.reason)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      );
  }),
);
