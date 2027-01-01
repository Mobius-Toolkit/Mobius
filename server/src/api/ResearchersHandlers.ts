import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Researchers } from "../Researchers.ts";
import { Api } from "./Api.ts";

export const ResearchersHandlers = HttpApiBuilder.group(
  Api,
  "researchers",
  Effect.fn(function* (handlers) {
    const researchers = yield* Researchers;

    return handlers
      .handle("startResearcher", ({ payload }) => researchers.start(payload))
      .handle("stopResearcher", ({ payload }) =>
        researchers.stop(payload).pipe(Effect.map((found) => ({ found }))),
      )
      .handle("stopWorkstreamResearchers", ({ payload }) =>
        researchers.stopWorkstream(payload).pipe(Effect.as({})),
      )
      .handle("messageResearcher", ({ payload }) =>
        researchers.message(payload).pipe(Effect.map((found) => ({ found }))),
      );
  }),
);
