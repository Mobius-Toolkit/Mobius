import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Switches } from "../Switches.ts";
import { Api } from "./Api.ts";

export const SwitchesHandlers = HttpApiBuilder.group(
  Api,
  "switches",
  Effect.fn(function* (handlers) {
    const switches = yield* Switches;

    return handlers
      .handle("getSwitches", () =>
        Effect.all({ off: switches.off, held: switches.held }).pipe(
          Effect.map(({ off, held }) => ({
            data: { start: !off.start, merge: !off.merge, repairs: !off.repairs, held },
          })),
        ),
      )
      .handle("setSwitch", ({ params, payload }) =>
        switches.set(params.kind, payload.on).pipe(Effect.map((record) => ({ record }))),
      );
  }),
);

export const SwitchControlHandlers = HttpApiBuilder.group(
  Api,
  "switchControl",
  Effect.fn(function* (handlers) {
    const switches = yield* Switches;

    return handlers
      .handle("switchesOff", () => switches.off)
      .handle("holdWork", ({ payload }) =>
        switches.hold(payload.kind, payload.repository, payload.issue).pipe(Effect.as({})),
      )
      .handle("repairIssue", ({ payload }) =>
        switches
          .repairIssue(payload.repository, payload.issue)
          .pipe(Effect.map((repair) => ({ repair }))),
      );
  }),
);
