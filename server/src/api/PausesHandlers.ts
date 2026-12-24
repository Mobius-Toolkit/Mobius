import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { PauseFailed } from "./Pauses.ts";
import { Pauses } from "../Pauses.ts";
import { Api } from "./Api.ts";

export const PausesHandlers = HttpApiBuilder.group(
  Api,
  "pauses",
  Effect.fn(function* (handlers) {
    const pauses = yield* Pauses;

    return handlers
      .handle("listPauses", () =>
        pauses.list.pipe(
          Effect.catchTag("GoSocketError", (error) =>
            Effect.fail(new PauseFailed({ error: error.message })),
          ),
          Effect.map((data) => ({ data })),
        ),
      )
      .handle("resumePause", ({ params }) =>
        pauses.resume(params.harness).pipe(Effect.map((record) => ({ record }))),
      );
  }),
);

export const PauseControlHandlers = HttpApiBuilder.group(
  Api,
  "pauseControl",
  Effect.fn(function* (handlers) {
    const pauses = yield* Pauses;

    return handlers
      .handle("pause", ({ payload }) => pauses.pause(payload))
      .handle("waitForPause", ({ payload }) => pauses.waitForPause(payload))
      .handle("forgetPauseWaiter", ({ payload }) =>
        pauses.forget(payload.session).pipe(Effect.as({})),
      )
      .handle("movePauseWaiters", ({ payload }) => pauses.move(payload.roles).pipe(Effect.as({})))
      .handle("endDuePauses", ({ payload }) => pauses.endDue(payload.now).pipe(Effect.as({})))
      .handle("notifyPauses", () => pauses.notify.pipe(Effect.as({})))
      .handle("endAuthPause", () => pauses.endAuthPause.pipe(Effect.as({})))
      .handle("hasFreeBinding", ({ payload }) =>
        pauses.hasFreeBinding(payload).pipe(Effect.map((free) => ({ free }))),
      );
  }),
);
