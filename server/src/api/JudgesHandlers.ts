import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Judges } from "../Judges.ts";
import { Api } from "./Api.ts";

export const JudgesHandlers = HttpApiBuilder.group(
  Api,
  "judges",
  Effect.fn(function* (handlers) {
    const judges = yield* Judges;

    return handlers
      .handle("runJudge", ({ payload }) => judges.run(payload))
      .handle("stopJudge", ({ payload }) =>
        judges.stop(payload.task).pipe(Effect.map((stopped) => ({ stopped }))),
      )
      .handle("judgeQuiet", ({ payload }) =>
        judges.quiet(payload).pipe(Effect.map((ended) => ({ ended }))),
      );
  }),
);
