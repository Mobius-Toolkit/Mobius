import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Operators } from "../Operators.ts";
import { Api } from "./Api.ts";

export const OperatorsHandlers = HttpApiBuilder.group(
  Api,
  "operators",
  Effect.fn(function* (handlers) {
    const operators = yield* Operators;

    return handlers
      .handle("startOperator", ({ payload }) => operators.start(payload))
      .handle("stopWorkstreamOperators", ({ payload }) =>
        operators.stopWorkstream(payload).pipe(Effect.as({})),
      )
      .handle("messageOperator", ({ payload }) =>
        operators.message(payload).pipe(Effect.map((found) => ({ found }))),
      );
  }),
);
