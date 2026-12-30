import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Checks } from "../Checks.ts";
import { Api } from "./Api.ts";

export const ChecksHandlers = HttpApiBuilder.group(
  Api,
  "checks",
  Effect.fn(function* (handlers) {
    const checks = yield* Checks;

    return handlers.handle("runCheck", ({ payload }) => checks.run(payload));
  }),
);

export const StartCheckHandlers = HttpApiBuilder.group(
  Api,
  "startCheck",
  Effect.fn(function* (handlers) {
    const checks = yield* Checks;

    return handlers.handle("startCheck", ({ params }) =>
      checks.startNow(params.id).pipe(Effect.map((record) => ({ record }))),
    );
  }),
);
