import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { CiBreaks } from "../CiBreaks.ts";
import { Api } from "./Api.ts";

export const CiBreaksHandlers = HttpApiBuilder.group(
  Api,
  "ciBreaks",
  Effect.fn(function* (handlers) {
    const breaks = yield* CiBreaks;

    return handlers
      .handle("readCiBreaks", ({ payload }) =>
        breaks
          .read(payload)
          .pipe(Effect.catchTags({ GoSocketError: Effect.die, GoNotFound: Effect.die })),
      )
      .handle("createCiBreakIssues", ({ payload }) =>
        breaks
          .createIssues(payload.repository)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("startCiBreakTasks", ({ payload }) =>
        breaks
          .startTasks(payload.repository)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("ciStop", ({ payload }) =>
        breaks.stop(payload.repository).pipe(Effect.map((issues) => ({ issues }))),
      )
      .handle("ciStopRefusal", ({ payload }) =>
        breaks
          .stopRefusal(payload.repository, payload.issue)
          .pipe(Effect.map((refusal) => ({ refusal }))),
      );
  }),
);

export const CiStopsHandlers = HttpApiBuilder.group(
  Api,
  "ciStops",
  Effect.fn(function* (handlers) {
    const breaks = yield* CiBreaks;

    return handlers.handle("listCiStops", () =>
      breaks.stops.pipe(Effect.map((data) => ({ data }))),
    );
  }),
);
