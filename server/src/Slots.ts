import { Context, Deferred, Effect, Layer } from "effect";
import type {
  EnterSlotQueue,
  RemoveSlotBinding,
  RestoreSlots,
  SlotChoice,
  SlotChoices,
  SlotEpoch,
  SlotState,
  SlotTaken,
  SlotWait,
  SlotWork,
  TakeSlot,
} from "./api/Slots.ts";

type Wait = typeof SlotWait.Type;
type Choice = typeof SlotChoice.Type;

const roleNames: ReadonlyArray<readonly [string, string]> = [
  ["lead_chat", "lead"],
  ["coordinator", "coordinator"],
  ["triager", "triager"],
  ["implementer", "implementer"],
  ["researcher", "researcher"],
  ["reviewer", "reviewer"],
  ["judge", "judge"],
  ["curator", "curator"],
  ["diagnoser", "diagnoser"],
  ["operator", "operator"],
];

const implementerRole = "implementer";
const slotKind = "slot";
const blockingKinds: ReadonlySet<string> = new Set(["paused", "no_access"]);

// first is true for a session that takes only the first binding. kept is the key of the kept binding, or null.
interface Pin {
  readonly first: boolean;
  readonly kept: string | null;
}

// held tells that the last reason of the session gave the drain, the Start switch, the access hold or the pause, so a
// later session does not wait for it. blocked tells that held comes from the pause or the access hold of the binding.
interface QueueEntry {
  readonly role: string;
  readonly since: bigint;
  ci: boolean;
  pin: Pin;
  held: boolean;
  blocked: boolean;
}

interface Counter {
  count: number;
}

interface Ticket {
  readonly role: string;
  readonly counter: Counter | undefined;
}

interface Rank {
  readonly class: number;
  readonly at: bigint;
  readonly kind: number;
  readonly id: number;
}

interface Ranked {
  readonly rank: Rank;
  readonly entry: QueueEntry;
}

const compareValues = (a: number | bigint, b: number | bigint) => (a < b ? -1 : a > b ? 1 : 0);

// The lowest rank gets the next slot. class is 0 for a CI task or a CI session, 1 for a task with work (a fix round or
// a conflict round) and 2 for the others. kind is 0 for a task and 1 for a session with no task.
const compareRanks = (a: Rank, b: Rank) =>
  compareValues(a.class, b.class) ||
  compareValues(a.at, b.at) ||
  compareValues(a.kind, b.kind) ||
  compareValues(a.id, b.id);

const samePin = (a: Pin, b: Pin) => a.first === b.first && a.kept === b.kept;

const fullReason = (maxes: Readonly<Record<string, number>>, count: number, role: string) => {
  const max = maxes[role] ?? 0;
  if (count < max) {
    return null;
  }
  const name = roleNames.find(([id]) => id === role)?.[1] ?? role;
  return `no free ${name} slot (${count}/${max})`;
};

// Each earlier session that fits takes a slot before the session, so a session of a full Role does not hold a later
// session of another Role.
const limitReason = (
  maxes: Readonly<Record<string, number>>,
  running: ReadonlyMap<string, number>,
  earlier: ReadonlyArray<string>,
  role: string,
) => {
  const counts = new Map(running);
  for (const other of earlier) {
    if (fullReason(maxes, counts.get(other) ?? 0, other) === null) {
      counts.set(other, (counts.get(other) ?? 0) + 1);
    }
  }
  return fullReason(maxes, counts.get(role) ?? 0, role);
};

const slotWait = (reason: string | null): Wait | null =>
  reason === null ? null : { kind: slotKind, reason };

const isFree = (choice: Choice) => choice.hold === null;

// A kept binding that has a hold while another binding has none does not count, because the session leaves its kept
// session then.
const keptChoice = (choices: ReadonlyArray<Choice>, kept: string | null) => {
  if (kept === null) {
    return undefined;
  }
  const choice = choices.find((candidate) => candidate.key === kept);
  if (choice === undefined || (!isFree(choice) && choices.some(isFree))) {
    return undefined;
  }
  return choice;
};

const countOf = (counts: ReadonlyMap<number, number>, choice: Choice) => counts.get(choice.id) ?? 0;

const waitsOn = (slots: typeof SlotChoices.Type, kept: string | null): Choice =>
  keptChoice(slots.choices, kept) ?? slots.choices[0] ?? { id: 0, key: "", max: 0, hold: null };

const isHeld = (slots: typeof SlotChoices.Type, kept: string | null) => {
  const choice = keptChoice(slots.choices, kept);
  return choice === undefined ? !slots.choices.some(isFree) : !isFree(choice);
};

// A session with a kept session takes only its binding, unless that binding has a hold and another binding has none.
// Else it takes the binding with no hold and a free slot that has the fewest sessions, and then the first in the list.
const pick = (
  choices: ReadonlyArray<Choice>,
  counts: ReadonlyMap<number, number>,
  kept: string | null,
): { readonly choice: Choice; readonly ok: boolean } | undefined => {
  const keptOne = keptChoice(choices, kept);
  if (keptOne !== undefined) {
    return { choice: keptOne, ok: isFree(keptOne) && countOf(counts, keptOne) < keptOne.max };
  }
  let best: Choice | undefined;
  for (const choice of choices) {
    if (!isFree(choice) || countOf(counts, choice) >= choice.max) {
      continue;
    }
    if (best === undefined || countOf(counts, choice) < countOf(counts, best)) {
      best = choice;
    }
  }
  return best === undefined ? undefined : { choice: best, ok: true };
};

const takeFor = (
  choices: ReadonlyArray<Choice>,
  counts: ReadonlyMap<number, number>,
  pin: Pin,
): { readonly choice: Choice; readonly ok: boolean } | undefined => {
  const first = choices[0];
  if (pin.first) {
    return first === undefined
      ? undefined
      : { choice: first, ok: countOf(counts, first) < first.max };
  }
  return pick(choices, counts, pin.kept);
};

export class Slots extends Context.Service<
  Slots,
  {
    enter(input: typeof EnterSlotQueue.Type): Effect.Effect<typeof SlotEpoch.Type>;
    leave(task: number, session: number): Effect.Effect<void>;
    take(input: typeof TakeSlot.Type): Effect.Effect<typeof SlotTaken.Type>;
    release(ticket: number): Effect.Effect<void>;
    wake: Effect.Effect<void>;
    wait(since: number): Effect.Effect<typeof SlotEpoch.Type>;
    restore(input: typeof RestoreSlots.Type): Effect.Effect<void>;
    replaceWork(work: ReadonlyArray<typeof SlotWork.Type>): Effect.Effect<void>;
    addWork(work: typeof SlotWork.Type): Effect.Effect<void>;
    currentWork: Effect.Effect<ReadonlyArray<typeof SlotWork.Type>>;
    state: Effect.Effect<typeof SlotState.Type>;
    removeBinding(input: typeof RemoveSlotBinding.Type): Effect.Effect<void>;
  }
>()("mobius/server/Slots") {
  static readonly layer = Layer.sync(Slots, () => {
    const running = new Map<string, number>();
    const bindings = new Map<number, Counter>();
    const queued = new Map<number, QueueEntry>();
    const waiting = new Map<number, QueueEntry>();
    const tickets = new Map<number, Ticket>();
    let work = new Map<number, typeof SlotWork.Type>();
    let replaced = false;
    let nextTicket = 1;
    const epoch = crypto.randomUUID();
    let version = 0;
    const gates = new Set<Deferred.Deferred<void>>();

    const notify = Effect.gen(function* () {
      version += 1;
      const open = [...gates];
      gates.clear();
      for (const gate of open) {
        yield* Deferred.succeed(gate, undefined);
      }
    });

    const taskRank = (task: number, queuedAt: bigint, ci: boolean): Rank => {
      if (ci) {
        return { class: 0, at: queuedAt, kind: 0, id: task };
      }
      const found = work.get(task);
      if (found !== undefined) {
        return { class: 1, at: BigInt(found.createdAt), kind: 0, id: task };
      }
      return { class: 2, at: queuedAt, kind: 0, id: task };
    };

    const waiterRank = (session: number, entry: QueueEntry): Rank => ({
      class: entry.ci ? 0 : 2,
      at: entry.since,
      kind: 1,
      id: session,
    });

    const enter = Effect.fn("Slots.enter")(function* (input: typeof EnterSlotQueue.Type) {
      const entry: QueueEntry = {
        role: input.role,
        since: BigInt(input.since),
        ci: input.ci,
        pin: { first: false, kept: null },
        held: input.held,
        blocked: false,
      };
      if (input.task !== 0) {
        queued.set(input.task, entry);
      } else {
        waiting.set(input.session, entry);
      }
      yield* notify;
      return { version, epoch };
    });

    const leave = Effect.fn("Slots.leave")(function* (task: number, session: number) {
      queued.delete(task);
      waiting.delete(session);
      yield* notify;
    });

    const take = Effect.fn("Slots.take")(function* (input: typeof TakeSlot.Type) {
      const { task, session, role } = input;
      const left: typeof SlotTaken.Type = {
        epoch,
        inQueue: false,
        reason: null,
        ticket: 0,
        binding: 0,
      };
      const found = task !== 0 ? queued.get(task) : waiting.get(session);
      if (found === undefined) {
        return left;
      }
      const entry = found;
      if (task === 0 && entry.ci !== input.ci) {
        entry.ci = input.ci;
        yield* notify;
      }
      let own = waiterRank(session, entry);
      if (task !== 0) {
        const queuedTask = input.queue.find((candidate) => candidate.id === task);
        if (queuedTask === undefined) {
          return left;
        }
        own = taskRank(task, BigInt(queuedTask.queuedAt), queuedTask.ci);
      }
      const earlier: Array<Ranked> = [];
      for (const candidate of input.queue) {
        const other = queued.get(candidate.id);
        const rank = taskRank(candidate.id, BigInt(candidate.queuedAt), candidate.ci);
        if (other !== undefined && !other.held && compareRanks(rank, own) < 0) {
          earlier.push({ rank, entry: other });
        }
      }
      for (const [otherSession, other] of waiting) {
        const rank = waiterRank(otherSession, other);
        if (!other.held && compareRanks(rank, own) < 0) {
          earlier.push({ rank, entry: other });
        }
      }
      earlier.sort((a, b) => compareRanks(a.rank, b.rank));
      const earlierRoles = earlier.map((other) => other.entry.role);

      let paused = input.paused;
      let noAccess = input.noAccess;
      let counts = new Map<number, number>();
      let chosen: Choice | undefined;
      let waitsForSlot = false;
      const slots = input.slots;
      if (slots !== null) {
        counts = new Map([...bindings].map(([id, counter]) => [id, counter.count]));
        const pin: Pin = {
          first: !input.followsRole,
          kept: !input.followsRole ? null : slots.kept,
        };
        if (!samePin(entry.pin, pin)) {
          entry.pin = pin;
          yield* notify;
        }
        for (const other of earlier) {
          if (other.entry.role !== implementerRole) {
            continue;
          }
          const taken = takeFor(slots.choices, counts, other.entry.pin);
          if (taken?.ok === true) {
            counts.set(taken.choice.id, countOf(counts, taken.choice) + 1);
          }
        }
        if (input.followsRole) {
          const picked = pick(slots.choices, counts, slots.kept);
          if (picked?.ok === true) {
            chosen = picked.choice;
            paused = null;
          } else {
            paused = waitsOn(slots, slots.kept).hold;
            waitsForSlot = !isHeld(slots, slots.kept);
          }
          noAccess = null;
        }
      }

      let reason: Wait | null = null;
      let held = true;
      if (input.draining !== null) {
        reason = input.draining;
      } else if (input.startOff !== null) {
        reason = input.startOff;
      } else if (paused !== null) {
        reason = paused;
        held = !waitsForSlot;
      } else if (noAccess !== null) {
        reason = noAccess;
      } else if (chosen !== undefined) {
        held = false;
      } else if (slots !== null) {
        held = false;
        const target = waitsOn(slots, input.followsRole ? slots.kept : null);
        reason = slotWait(fullReason({ [role]: target.max }, countOf(counts, target), role));
      } else {
        held = false;
        reason = slotWait(limitReason(input.maxes, running, earlierRoles, role));
      }

      if (reason !== null) {
        const blocked = held && blockingKinds.has(reason.kind);
        const changed = entry.held !== held;
        entry.held = held;
        entry.blocked = blocked;
        if (changed) {
          yield* notify;
        }
        return { epoch, inQueue: true, reason, ticket: 0, binding: 0 };
      }

      running.set(role, (running.get(role) ?? 0) + 1);
      let counter: Counter | undefined;
      let binding = 0;
      if (slots !== null) {
        binding = chosen?.id ?? 0;
        counter = bindings.get(binding) ?? { count: 0 };
        bindings.set(binding, counter);
        counter.count += 1;
      }
      const ticket = nextTicket;
      nextTicket += 1;
      tickets.set(ticket, { role, counter });
      queued.delete(task);
      waiting.delete(session);
      return { epoch, inQueue: true, reason: null, ticket, binding };
    });

    const release = Effect.fn("Slots.release")(function* (id: number) {
      const ticket = tickets.get(id);
      if (ticket === undefined) {
        return;
      }
      tickets.delete(id);
      running.set(ticket.role, (running.get(ticket.role) ?? 0) - 1);
      if (ticket.counter !== undefined) {
        ticket.counter.count -= 1;
      }
      yield* notify;
    });

    const wait = Effect.fn("Slots.wait")(function* (since: number) {
      if (version > since) {
        return { version, epoch };
      }
      const gate = yield* Deferred.make<void>();
      gates.add(gate);
      yield* Deferred.await(gate).pipe(Effect.onExit(() => Effect.sync(() => gates.delete(gate))));
      return { version, epoch };
    });

    const restore = (input: typeof RestoreSlots.Type) =>
      Effect.gen(function* () {
        for (const slot of input.slots) {
          running.set(slot.role, (running.get(slot.role) ?? 0) + 1);
          let counter: Counter | undefined;
          if (slot.role === implementerRole) {
            counter = bindings.get(slot.binding) ?? { count: 0 };
            bindings.set(slot.binding, counter);
            counter.count += 1;
          }
          tickets.set(slot.ticket, { role: slot.role, counter });
          nextTicket = Math.max(nextTicket, slot.ticket + 1);
        }
        yield* notify;
      });

    const replaceWork = Effect.fn("Slots.replaceWork")(function* (
      next: ReadonlyArray<typeof SlotWork.Type>,
    ) {
      const same =
        next.length === work.size &&
        next.every((item) => {
          const old = work.get(item.task);
          return (
            old !== undefined &&
            old.repository === item.repository &&
            old.pullRequest === item.pullRequest &&
            BigInt(old.createdAt) === BigInt(item.createdAt)
          );
        });
      work = new Map(next.map((item) => [item.task, item]));
      replaced = true;
      if (!same) {
        yield* notify;
      }
    });

    const addWork = Effect.fn("Slots.addWork")(function* (item: typeof SlotWork.Type) {
      work.set(item.task, item);
      yield* notify;
    });

    const removeBinding = (input: typeof RemoveSlotBinding.Type) =>
      Effect.sync(() => {
        if (input.replaceWith === undefined) {
          bindings.delete(input.id);
          return;
        }
        const counter = bindings.get(input.replaceWith);
        if (counter === undefined) {
          bindings.delete(input.id);
        } else {
          bindings.set(input.id, counter);
        }
        bindings.delete(input.replaceWith);
      });

    return Slots.of({
      enter,
      leave,
      take,
      release,
      wake: notify,
      wait,
      restore,
      replaceWork,
      addWork,
      currentWork: Effect.sync(() => [...work.values()]),
      state: Effect.sync(() => ({
        running: Object.fromEntries(running),
        blocked: [...queued]
          .filter(([, entry]) => entry.role === implementerRole && entry.blocked)
          .map(([task]) => task),
        replaced,
      })),
      removeBinding,
    });
  });
}
