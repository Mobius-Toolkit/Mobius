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
      .handle("accessHold", ({ payload }) =>
        access.hold(payload).pipe(Effect.map((hold) => ({ hold }))),
      )
      .handle("accessCheck", ({ payload }) =>
        access.check(payload.current, payload.next).pipe(Effect.map((refused) => ({ refused }))),
      );
  }),
);
