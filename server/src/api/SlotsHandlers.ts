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
      .handle("enterSlotQueue", ({ payload }) => slots.enter(payload))
      .handle("leaveSlotQueue", ({ payload }) =>
        slots.leave(payload.task, payload.session).pipe(Effect.as({})),
      )
      .handle("takeSlot", ({ payload }) => slots.take(payload))
      .handle("releaseSlot", ({ payload }) => slots.release(payload.ticket).pipe(Effect.as({})))
      .handle("wakeQueue", () => slots.wake.pipe(Effect.as({})))
      .handle("waitQueue", ({ payload }) => slots.wait(payload.version))
      .handle("restoreSlots", ({ payload }) => slots.restore(payload).pipe(Effect.as({})))
      .handle("replaceWork", ({ payload }) => slots.replaceWork(payload.work).pipe(Effect.as({})))
      .handle("addWork", ({ payload }) => slots.addWork(payload).pipe(Effect.as({})))
      .handle("currentWork", () => slots.currentWork.pipe(Effect.map((work) => ({ work }))))
      .handle("slotState", () => slots.state)
      .handle("removeSlotBinding", ({ payload }) =>
        slots.removeBinding(payload).pipe(Effect.as({})),
      );
  }),
);
