import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { CopyState } from "../CopyState.ts";
import { Api } from "./Api.ts";

export const CopyStateHandlers = HttpApiBuilder.group(
  Api,
  "copyState",
  Effect.fn(function* (handlers) {
    const copyState = yield* CopyState;

    return handlers.handle("changeCopiedLabels", ({ payload }) =>
      copyState
        .changeCopiedLabels(payload.repository, payload.number, payload.add, payload.remove)
        .pipe(Effect.as({})),
    );
  }),
);
