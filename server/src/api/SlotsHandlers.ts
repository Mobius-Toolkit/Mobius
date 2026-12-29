import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Slots } from "../Slots.ts";
import { Api } from "./Api.ts";

export const SlotsHandlers = HttpApiBuilder.group(
  Api,
  "slots",
  Effect.fn(function* (handlers) {
    const slots = yield* Slots;

    return handlers
      .handle("wakeQueue", () => slots.wake.pipe(Effect.as({})))
      .handle("replaceWork", ({ payload }) => slots.replaceWork(payload.work).pipe(Effect.as({})))
      .handle("addWork", ({ payload }) => slots.addWork(payload).pipe(Effect.as({})))
      .handle("currentWork", () => slots.currentWork.pipe(Effect.map((work) => ({ work }))))
      .handle("slotState", () => slots.state)
      .handle("removeSlotBinding", ({ payload }) =>
        slots.removeBinding(payload).pipe(Effect.as({})),
      );
  }),
);
