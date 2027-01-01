import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Triagers } from "../Triagers.ts";
import { Api } from "./Api.ts";

export const TriagersHandlers = HttpApiBuilder.group(
  Api,
  "triagers",
  Effect.fn(function* (handlers) {
    const triagers = yield* Triagers;

    return handlers
      .handle("restartTriager", ({ payload }) =>
        triagers.restart(payload.repository, payload.number).pipe(Effect.as({})),
      )
      .handle("stopTriager", ({ payload }) =>
        triagers.stop(payload.repository, payload.number).pipe(Effect.as({})),
      )
      .handle("addTriagerTurn", ({ payload }) =>
        triagers.addTurn(payload.repository, payload.number).pipe(Effect.as({})),
      )
      .handle("triaging", ({ payload }) =>
        triagers.triaging(payload).pipe(Effect.map((triaging) => ({ triaging }))),
      )
      .handle("startHeldTriagers", ({ payload }) =>
        triagers.startHeld(payload.repository).pipe(Effect.as({})),
      );
  }),
);
