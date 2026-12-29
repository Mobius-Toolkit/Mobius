import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { HarnessChoices } from "../HarnessChoices.ts";
import { Api } from "./Api.ts";

export const HarnessesHandlers = HttpApiBuilder.group(
  Api,
  "harnesses",
  Effect.fn(function* (handlers) {
    const harnesses = yield* HarnessChoices;

    return handlers.handle("listHarnesses", () =>
      harnesses.list.pipe(Effect.map((data) => ({ data }))),
    );
  }),
);

export const HarnessReadsHandlers = HttpApiBuilder.group(
  Api,
  "harnessReads",
  Effect.fn(function* (handlers) {
    const harnesses = yield* HarnessChoices;

    return handlers
      .handle("readHarnesses", () => harnesses.start.pipe(Effect.as({})))
      .handle("checkEffort", ({ payload }) =>
        harnesses.refusesEffort(payload).pipe(Effect.map((refused) => ({ refused }))),
      );
  }),
);
