import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Steps } from "../Steps.ts";
import { Api } from "./Api.ts";

export const StepsHandlers = HttpApiBuilder.group(
  Api,
  "steps",
  Effect.fn(function* (handlers) {
    const steps = yield* Steps;

    return handlers.handle("addStep", ({ payload }) => steps.add(payload).pipe(Effect.as({})));
  }),
);
