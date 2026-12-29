import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Access } from "../Access.ts";
import { Api } from "./Api.ts";

export const AccessHandlers = HttpApiBuilder.group(
  Api,
  "access",
  Effect.fn(function* (handlers) {
    const access = yield* Access;

    return handlers
      .handle("accessStates", ({ payload }) =>
        access.states(payload.keys).pipe(Effect.map((states) => ({ states }))),
      )
      .handle("accessCheck", ({ payload }) =>
        access.check(payload.current, payload.next).pipe(Effect.map((refused) => ({ refused }))),
      );
  }),
);
