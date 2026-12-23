import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber, Layer } from "effect";
import type { SlotChoice, SlotWait } from "../src/api/Slots.ts";
import { Slots } from "../src/Slots.ts";

const maxes = {
  lead_chat: 8,
  coordinator: 1,
  triager: 1,
  implementer: 2,
  researcher: 1,
  reviewer: 1,
  judge: 1,
  curator: 1,
  diagnoser: 1,
  operator: 1,
};

const seconds = (value: number) => String(value * 1_000_000_000);
const none = null;

interface Session {
  readonly task: number;
  readonly session: number;
  readonly role: string;
  readonly since: number;
  readonly ci?: boolean;
  readonly queuedAt?: number;
}

const enter = Effect.fn("enter")(function* (who: Session) {
  const slots = yield* Slots;
  yield* slots.enter({
    task: who.task,
    session: who.session,
    role: who.role,
    since: seconds(who.since),
    ci: who.ci ?? false,
    held: false,
  });
});

const take = Effect.fn("take")(function* (
  who: Session,
  queue: ReadonlyArray<Session>,
  options: {
    readonly followsRole?: boolean;
    readonly paused?: typeof SlotWait.Type;
    readonly choices?: ReadonlyArray<typeof SlotChoice.Type>;
    readonly maxes?: Readonly<Record<string, number>>;
  } = {},
) {
  const slots = yield* Slots;
  return yield* slots.take({
    task: who.task,
    session: who.session,
    role: who.role,
    ci: who.ci ?? false,
    followsRole: options.followsRole ?? false,
    worker: true,
    draining: none,
    startOff: none,
    paused: options.paused ?? none,
    noAccess: none,
    queue: queue
      .filter((other) => other.task !== 0)
      .map((other) => ({
        id: other.task,
        queuedAt: seconds(other.queuedAt ?? other.since),
        ci: other.ci ?? false,
      })),
    maxes: options.maxes ?? maxes,
    slots: options.choices === undefined ? none : { choices: options.choices, kept: none },
  });
});

const implementer = (task: number, since: number): Session => ({
  task,
  session: task,
  role: "implementer",
  since,
});

describe("the slots and the queue of the Bun process", () => {
  it.effect("a session with a free slot takes it and gives its count", () =>
    Effect.gen(function* () {
      const who = implementer(1, 1);
      yield* enter(who);
      const taken = yield* take(who, [who]);
      assert.isTrue(taken.inQueue);
      assert.isNull(taken.reason);
      const slots = yield* Slots;
      assert.strictEqual((yield* slots.state).running["implementer"], 1);
      yield* slots.release(taken.ticket);
      assert.strictEqual((yield* slots.state).running["implementer"], 0);
    }).pipe(Effect.provide(Slots.layer)),
  );

  it.effect("a full Role gives its count, and a Lead limit holds a Lead session", () =>
    Effect.gen(function* () {
      const slots = yield* Slots;
      const first = implementer(11, 1);
      const second = implementer(12, 2);
      const third = implementer(13, 3);
      const queue = [first, second, third];
      yield* Effect.forEach(queue, enter);
      const held = [yield* take(first, queue), yield* take(second, queue)];
      const waiting = yield* take(third, queue);
      assert.deepStrictEqual(waiting.reason, {
        kind: "slot",
        reason: "no free implementer slot (2/2)",
      });
      yield* Effect.forEach(held, (taken) => slots.release(taken.ticket));
      yield* slots.leave(third.task, third.session);

      const lead: Session = { task: 0, session: 21, role: "lead_chat", since: 1 };
      yield* enter(lead);
      const limited = yield* take(lead, [], { maxes: { ...maxes, lead_chat: 0 } });
      assert.deepStrictEqual(limited.reason, { kind: "slot", reason: "no free lead slot (0/0)" });
      yield* slots.leave(lead.task, lead.session);
    }).pipe(Effect.provide(Slots.layer)),
  );

  it.effect(
    "an earlier session that fits takes the last slot, and a full Role holds no other Role",
    () =>
      Effect.gen(function* () {
        const slots = yield* Slots;
        const early: Session = { task: 0, session: 31, role: "implementer", since: 1 };
        const late: Session = { task: 0, session: 32, role: "implementer", since: 2 };
        const full = { ...maxes, implementer: 1 };
        yield* Effect.forEach([early, late], enter);
        const waiting = yield* take(late, [], { maxes: full });
        assert.deepStrictEqual(waiting.reason, {
          kind: "slot",
          reason: "no free implementer slot (1/1)",
        });
        const taken = yield* take(early, [], { maxes: full });
        assert.isNull(taken.reason);
        yield* slots.release(taken.ticket);
        yield* slots.leave(0, early.session);
        yield* slots.leave(0, late.session);

        const reviewer: Session = { task: 0, session: 33, role: "reviewer", since: 5 };
        const first: Session = { task: 0, session: 34, role: "implementer", since: 1 };
        const second: Session = { task: 0, session: 35, role: "implementer", since: 2 };
        yield* Effect.forEach([first, second, reviewer], enter);
        yield* take(first, [], { maxes: { ...maxes, implementer: 0 } });
        const other = yield* take(reviewer, []);
        assert.isNull(other.reason);
        yield* slots.release(other.ticket);
        yield* Effect.forEach([first, second, reviewer], (who) => slots.leave(0, who.session));
      }).pipe(Effect.provide(Slots.layer)),
  );

  it.effect("the queue keeps the order of the time, the work and the CI tasks", () =>
    Effect.gen(function* () {
      const slots = yield* Slots;
      const old = implementer(41, 10);
      const withWork = implementer(42, 20);
      const ci: Session = { ...implementer(43, 30), ci: true };
      const queue = [old, withWork, ci];
      yield* Effect.forEach(queue, enter);
      yield* slots.replaceWork([
        { task: 42, repository: "owner/shop", pullRequest: 7, createdAt: seconds(500) },
      ]);
      const one = { ...maxes, implementer: 1 };
      assert.isNotNull((yield* take(old, queue, { maxes: one })).reason);
      assert.isNotNull((yield* take(withWork, queue, { maxes: one })).reason);
      const first = yield* take(ci, queue, { maxes: one });
      assert.isNull(first.reason);
      yield* slots.release(first.ticket);
      yield* slots.leave(ci.task, ci.session);
      const second = yield* take(withWork, queue, { maxes: one });
      assert.isNull(second.reason);
      yield* slots.release(second.ticket);
      yield* slots.leave(withWork.task, withWork.session);
      const third = yield* take(old, queue, { maxes: one });
      assert.isNull(third.reason);
      yield* slots.release(third.ticket);
      yield* slots.leave(old.task, old.session);
      yield* slots.replaceWork([]);
    }).pipe(Effect.provide(Slots.layer)),
  );

  it.effect(
    "a later session takes no slot of a freeing binding before an earlier session that waits for it",
    () =>
      Effect.gen(function* () {
        const slots = yield* Slots;
        const paused = { kind: "paused", reason: "paused until 2100-01-01 00:00 UTC" };
        const choices: ReadonlyArray<typeof SlotChoice.Type> = [
          { id: 0, key: "devin", max: 1, hold: paused },
          { id: 1, key: "claude", max: 1, hold: none },
        ];
        const holder = implementer(0, 0);
        const earlier: Session = { task: 0, session: 51, role: "implementer", since: 1 };
        const later: Session = { task: 0, session: 52, role: "implementer", since: 2 };
        yield* Effect.forEach([holder, earlier, later].slice(1), enter);
        yield* slots.enter({
          task: 0,
          session: 50,
          role: "implementer",
          since: seconds(0),
          ci: false,
          held: false,
        });
        const holding = yield* take({ ...holder, session: 50 }, [], { choices, followsRole: true });
        assert.isNull(holding.reason);
        assert.strictEqual(holding.binding, 1);
        const first = yield* take(earlier, [], { choices, followsRole: true });
        assert.isNotNull(first.reason);
        yield* slots.release(holding.ticket);
        const second = yield* take(later, [], { choices, followsRole: true });
        assert.isNotNull(second.reason);
        yield* slots.leave(0, 51);
        yield* slots.leave(0, 52);
      }).pipe(Effect.provide(Slots.layer)),
  );

  it.effect(
    "a held queued task of an Implementer is blocked, and a wait gives the next change",
    () =>
      Effect.gen(function* () {
        const slots = yield* Slots;
        const who = implementer(61, 1);
        yield* enter(who);
        const paused = { kind: "paused", reason: "paused until 2100-01-01 00:00 UTC" };
        const taken = yield* take(who, [who], { paused });
        assert.deepStrictEqual(taken.reason, paused);
        assert.deepStrictEqual((yield* slots.state).blocked, [61]);

        const { version } = yield* slots.wait(-1);
        const waiting = yield* Effect.forkChild(slots.wait(version));
        yield* slots.wake;
        assert.isAbove((yield* Fiber.join(waiting)).version, version);
        yield* slots.leave(61, 61);
        assert.deepStrictEqual((yield* slots.state).blocked, []);
      }).pipe(Effect.provide(Slots.layer)),
  );

  it.effect("the counter of a removed binding moves to the first binding", () =>
    Effect.gen(function* () {
      const slots = yield* Slots;
      const choices: ReadonlyArray<typeof SlotChoice.Type> = [
        { id: 0, key: "first", max: 1, hold: none },
        { id: 7, key: "second", max: 1, hold: none },
      ];
      const first: Session = { task: 0, session: 71, role: "implementer", since: 1 };
      const second: Session = { task: 0, session: 72, role: "implementer", since: 2 };
      yield* Effect.forEach([first, second], enter);
      const a = yield* take(first, [], { choices, followsRole: true });
      const b = yield* take(second, [], { choices, followsRole: true });
      assert.deepStrictEqual([a.binding, b.binding].toSorted(), [0, 7]);
      yield* slots.removeBinding({ id: 0, replaceWith: 7 });
      const only = [{ id: 0, key: "second", max: 1, hold: none }];
      const third: Session = { task: 0, session: 73, role: "implementer", since: 3 };
      yield* enter(third);
      const full = yield* take(third, [], { choices: only, followsRole: true });
      assert.isNotNull(full.reason);
      yield* slots.release(a.ticket);
      yield* slots.release(b.ticket);
      yield* slots.leave(0, 73);
    }).pipe(Effect.provide(Slots.layer)),
  );

  it.effect("a new process has a new epoch, and the restored slots count against the limits", () =>
    Effect.gen(function* () {
      const old = yield* Effect.provide(
        Effect.gen(function* () {
          return (yield* (yield* Slots).wait(-1)).epoch;
        }),
        Layer.fresh(Slots.layer),
      );
      const slots = yield* Slots;
      const current = yield* slots.wait(-1);
      assert.notStrictEqual(current.epoch, old);

      yield* slots.restore({
        slots: [
          { ticket: 5, role: "implementer", binding: 0 },
          { ticket: 6, role: "implementer", binding: 0 },
        ],
      });
      const waiting = implementer(81, 1);
      const entered = yield* slots.enter({
        task: waiting.task,
        session: waiting.session,
        role: waiting.role,
        since: seconds(1),
        ci: false,
        held: false,
      });
      assert.strictEqual(entered.epoch, current.epoch);
      const choices = [{ id: 0, key: "first", max: 2, hold: none }];
      const blocked = yield* take(waiting, [waiting], { choices, followsRole: true });
      assert.deepStrictEqual(blocked.reason, {
        kind: "slot",
        reason: "no free implementer slot (2/2)",
      });
      yield* slots.release(5);
      const taken = yield* take(waiting, [waiting], { choices, followsRole: true });
      assert.isNull(taken.reason);
      assert.isAbove(taken.ticket, 6);
      assert.strictEqual((yield* slots.state).running["implementer"], 2);
    }).pipe(Effect.provide(Slots.layer)),
  );
});
