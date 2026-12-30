import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { CoordinatorAsk } from "../CoordinatorAsk.ts";
import { MissingWorkstreams } from "../MissingWorkstreams.ts";
import { OpenRequests } from "../OpenRequests.ts";
import { StopNotices } from "../StopNotices.ts";
import { Withdraw } from "../Withdraw.ts";
import { Api } from "./Api.ts";

export const NoticesHandlers = HttpApiBuilder.group(
  Api,
  "notices",
  Effect.fn(function* (handlers) {
    const stopNotices = yield* StopNotices;
    const missing = yield* MissingWorkstreams;
    const openRequests = yield* OpenRequests;
    const withdraw = yield* Withdraw;
    const coordinatorAsk = yield* CoordinatorAsk;

    return handlers
      .handle("sendStopNotices", ({ payload }) =>
        stopNotices.send(payload.repository, payload.task).pipe(Effect.as({})),
      )
      .handle("syncMissingWorkstreams", ({ payload }) =>
        missing
          .sync(payload.organizations, payload.onlyChanged)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("dismissMissingWorkstream", ({ payload }) =>
        missing.dismissed(payload.organization, payload.kind).pipe(Effect.as({})),
      )
      .handle("openRequests", ({ payload }) =>
        openRequests.section(payload).pipe(Effect.map((section) => ({ section }))),
      )
      .handle("withdraw", ({ payload }) =>
        withdraw.withdraw(payload, payload.id).pipe(Effect.catchTag("GoSocketError", Effect.die)),
      )
      .handle("coordinatorAsk", ({ payload }) =>
        coordinatorAsk.ask(payload).pipe(Effect.catchTag("GoSocketError", Effect.die)),
      );
  }),
);
