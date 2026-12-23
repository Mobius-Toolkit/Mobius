import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

export const SlotWait = Schema.Struct({ kind: Schema.String, reason: Schema.String });

// Times are nanoseconds since the Unix epoch, as decimal text, because a JSON number loses digits at this size.
const Nanoseconds = Schema.String;

// key is the text that equals for equal Role bindings.
export const SlotChoice = Schema.Struct({
  id: Schema.Int,
  key: Schema.String,
  max: Schema.Int,
  hold: Schema.NullOr(SlotWait),
});

// kept is the key of the binding of the kept session of the task, or null.
export const SlotChoices = Schema.Struct({
  choices: Schema.Array(SlotChoice),
  kept: Schema.NullOr(Schema.String),
});

export const EnterSlotQueue = Schema.Struct({
  task: Schema.Int,
  session: Schema.Int,
  role: Schema.String,
  since: Nanoseconds,
  ci: Schema.Boolean,
  held: Schema.Boolean,
});

export const LeaveSlotQueue = Schema.Struct({ task: Schema.Int, session: Schema.Int });

export const QueuedTask = Schema.Struct({
  id: Schema.Int,
  queuedAt: Nanoseconds,
  ci: Schema.Boolean,
});

// draining and startOff hold the wait to show, or null. maxes has the max of each Role.
export const TakeSlot = Schema.Struct({
  task: Schema.Int,
  session: Schema.Int,
  role: Schema.String,
  ci: Schema.Boolean,
  followsRole: Schema.Boolean,
  worker: Schema.Boolean,
  draining: Schema.NullOr(SlotWait),
  startOff: Schema.NullOr(SlotWait),
  paused: Schema.NullOr(SlotWait),
  noAccess: Schema.NullOr(SlotWait),
  queue: Schema.Array(QueuedTask),
  maxes: Schema.Record(Schema.String, Schema.Int),
  slots: Schema.NullOr(SlotChoices),
});

// inQueue is false when the task is not in the queue. A null reason tells that the session took a slot: ticket is the
// id to release it, and binding is the id of the Implementer binding of the slot.
export const SlotTaken = Schema.Struct({
  epoch: Schema.String,
  inQueue: Schema.Boolean,
  reason: Schema.NullOr(SlotWait),
  ticket: Schema.Int,
  binding: Schema.Int,
});

export const ReleaseSlot = Schema.Struct({ ticket: Schema.Int });

export const SlotVersion = Schema.Struct({ version: Schema.Int });

// epoch is the same for the life of one Bun process. A client that sees a new epoch sends its state again.
export const SlotEpoch = Schema.Struct({ version: Schema.Int, epoch: Schema.String });

// Each held slot of a session that runs: ticket and binding are the values that Bun gave to the session.
export const RestoreSlots = Schema.Struct({
  slots: Schema.Array(
    Schema.Struct({ ticket: Schema.Int, role: Schema.String, binding: Schema.Int }),
  ),
});

export const SlotWork = Schema.Struct({
  task: Schema.Int,
  repository: Schema.String,
  pullRequest: Schema.Int,
  createdAt: Nanoseconds,
});

export const ReplaceWork = Schema.Struct({ work: Schema.Array(SlotWork) });

export const SlotWorkList = Schema.Struct({ work: Schema.Array(SlotWork) });

// blocked has the id of each queued task of an Implementer session whose binding has a pause or an access hold.
// replaced tells that a ReplaceWork happened since the start.
export const SlotState = Schema.Struct({
  running: Schema.Record(Schema.String, Schema.Int),
  blocked: Schema.Array(Schema.Int),
  replaced: Schema.Boolean,
});

// With replaceWith, the counter of the binding replaceWith moves to the binding id. Else the binding id has no counter.
export const RemoveSlotBinding = Schema.Struct({
  id: Schema.Int,
  replaceWith: Schema.optional(Schema.Int),
});

const done = Schema.Struct({});

export class SlotsApiGroup extends HttpApiGroup.make("slots").add(
  HttpApiEndpoint.post("enterSlotQueue", "/internal/slots/enter", {
    payload: EnterSlotQueue,
    success: SlotEpoch,
  }),
  HttpApiEndpoint.post("leaveSlotQueue", "/internal/slots/leave", {
    payload: LeaveSlotQueue,
    success: done,
  }),
  HttpApiEndpoint.post("takeSlot", "/internal/slots/take", {
    payload: TakeSlot,
    success: SlotTaken,
  }),
  HttpApiEndpoint.post("releaseSlot", "/internal/slots/release", {
    payload: ReleaseSlot,
    success: done,
  }),
  HttpApiEndpoint.post("wakeQueue", "/internal/slots/wake", { success: done }),
  HttpApiEndpoint.post("waitQueue", "/internal/slots/wait", {
    payload: SlotVersion,
    success: SlotEpoch,
  }),
  HttpApiEndpoint.post("restoreSlots", "/internal/slots/restore", {
    payload: RestoreSlots,
    success: done,
  }),
  HttpApiEndpoint.post("replaceWork", "/internal/slots/work/replace", {
    payload: ReplaceWork,
    success: done,
  }),
  HttpApiEndpoint.post("addWork", "/internal/slots/work/add", {
    payload: SlotWork,
    success: done,
  }),
  HttpApiEndpoint.get("currentWork", "/internal/slots/work", { success: SlotWorkList }),
  HttpApiEndpoint.get("slotState", "/internal/slots/state", { success: SlotState }),
  HttpApiEndpoint.post("removeSlotBinding", "/internal/slots/bindings/remove", {
    payload: RemoveSlotBinding,
    success: done,
  }),
) {}
