import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { BlockerCycles } from "../BlockerCycles.ts";
import { Api } from "./Api.ts";

export const BlockerCyclesHandlers = HttpApiBuilder.group(
  Api,
  "blockerCycles",
  Effect.fn(function* (handlers) {
    const cycles = yield* BlockerCycles;

    return handlers.handle("report", () =>
      cycles.report.pipe(
        Effect.catch((error) =>
          Effect.logWarning("report the cycles of blockers").pipe(
            Effect.annotateLogs({ error: String(error) }),
          ),
        ),
        Effect.as({}),
      ),
    );
  }),
);
