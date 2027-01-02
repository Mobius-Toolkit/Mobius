import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { CiBreaks } from "../CiBreaks.ts";
import { Api } from "./Api.ts";

export const CiBreaksHandlers = HttpApiBuilder.group(
  Api,
  "ciBreaks",
  Effect.fn(function* (handlers) {
    const breaks = yield* CiBreaks;

    return handlers.handle("readCiBreaks", ({ payload }) =>
      breaks
        .read(payload)
        .pipe(Effect.catchTags({ GoSocketError: Effect.die, GoNotFound: Effect.die })),
    );
  }),
);
