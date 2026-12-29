import { BunServices } from "@effect/platform-bun";
import { assert, describe, it } from "@effect/vitest";
import { DateTime, Duration, Effect, Layer, Ref } from "effect";
import { TestClock } from "effect/testing";
import { Access } from "../src/Access.ts";
import { AcpRunner } from "../src/AcpRunner.ts";
import { SessionFailed } from "../src/api/Sessions.ts";
import { GoRoles } from "../src/GoRoles.ts";
import { Pauses } from "../src/Pauses.ts";
import { Slots } from "../src/Slots.ts";

const key = { harness: "devin", model: "sonnet", effort: "" };
const limit = { code: -32603, message: "usage limit reached", data: "resets in 2 hours" };

const starts = Ref.makeUnsafe(0);
const failure = Ref.makeUnsafe<SessionFailed | undefined>(undefined);
const paused = Ref.makeUnsafe(false);
const pauses = Ref.makeUnsafe<ReadonlyArray<string>>([]);
const syncs = Ref.makeUnsafe(0);
const wakes = Ref.makeUnsafe(0);

const services = Access.layer.pipe(
  Layer.provide([
    Layer.mock(AcpRunner)({
      access: () =>
        Ref.update(starts, (count) => count + 1).pipe(
          Effect.andThen(Ref.get(failure)),
          Effect.flatMap((failed) => (failed === undefined ? Effect.void : Effect.fail(failed))),
        ),
    }),
    Layer.mock(GoRoles)({
      accessKeys: DateTime.now.pipe(Effect.map((now) => ({ keys: [key], now }))),
      accessSync: Ref.update(syncs, (count) => count + 1),
      applied: Effect.void,
    }),
    Layer.mock(Pauses)({
      isPaused: () => Ref.get(paused),
      notify: Effect.void,
      pause: (request) =>
        Ref.update(pauses, (all) => [...all, request.harness]).pipe(
          Effect.andThen(
            Effect.succeed({
              paused: request.trigger.kind === "error" && request.trigger.error.code === limit.code,
              until: "2026-10-05T02:00:00Z",
            }),
          ),
        ),
    }),
    Layer.mock(Slots)({ wake: Ref.update(wakes, (count) => count + 1) }),
  ]),
  Layer.provideMerge(BunServices.layer),
);

const reset = Effect.gen(function* () {
  yield* Ref.set(starts, 0);
  yield* Ref.set(failure, undefined);
  yield* Ref.set(paused, false);
  yield* Ref.set(pauses, []);
  yield* Ref.set(syncs, 0);
  yield* Ref.set(wakes, 0);
});

const state = Effect.gen(function* () {
  const access = yield* Access;
  return (yield* access.states([key]))[0];
});

describe("the access check", () => {
  it.effect("check a key with no result one time and keep its pass", () =>
    Effect.gen(function* () {
      yield* reset;
      const access = yield* Access;

      yield* access.checkAll;
      yield* access.checkAll;

      assert.strictEqual(yield* Ref.get(starts), 1);
      assert.deepStrictEqual(yield* state, { checked: true, passed: true, reason: "" });
      assert.strictEqual(yield* Ref.get(syncs), 2);
      assert.isAbove(yield* Ref.get(wakes), 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect("check a failed key again after one hour and not before", () =>
    Effect.gen(function* () {
      yield* reset;
      const access = yield* Access;
      yield* Ref.set(failure, new SessionFailed({ error: "devin: no key" }));
      yield* access.checkAll;
      assert.deepStrictEqual(yield* state, {
        checked: true,
        passed: false,
        reason: "devin: no key",
      });

      yield* TestClock.adjust(Duration.minutes(59));
      yield* access.checkAll;
      assert.strictEqual(yield* Ref.get(starts), 1);

      yield* TestClock.adjust(Duration.minutes(1));
      yield* Ref.set(failure, undefined);
      yield* access.checkAll;
      assert.strictEqual(yield* Ref.get(starts), 2);
      assert.deepStrictEqual(yield* state, { checked: true, passed: true, reason: "" });
    }).pipe(Effect.provide(services)),
  );

  it.effect("run no check for a key whose Harness has a pause", () =>
    Effect.gen(function* () {
      yield* reset;
      const access = yield* Access;
      yield* Ref.set(paused, true);

      yield* access.checkAll;

      assert.strictEqual(yield* Ref.get(starts), 0);
      assert.deepStrictEqual(yield* state, { checked: false, passed: false, reason: "" });
    }).pipe(Effect.provide(services)),
  );

  it.effect("pause the Harness for a usage limit and store no result", () =>
    Effect.gen(function* () {
      yield* reset;
      const access = yield* Access;
      yield* Ref.set(failure, new SessionFailed({ error: "devin: usage limit", acp: limit }));

      yield* access.checkAll;

      assert.deepStrictEqual(yield* Ref.get(pauses), ["devin"]);
      assert.deepStrictEqual(yield* state, { checked: false, passed: false, reason: "" });
      assert.strictEqual(yield* Ref.get(syncs), 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("store the failure of an error that is no usage limit", () =>
    Effect.gen(function* () {
      yield* reset;
      const access = yield* Access;
      yield* Ref.set(
        failure,
        new SessionFailed({ error: "devin: no key", acp: { code: 1, message: "no key" } }),
      );

      yield* access.checkAll;

      assert.deepStrictEqual(yield* Ref.get(pauses), ["devin"]);
      assert.deepStrictEqual(yield* state, {
        checked: true,
        passed: false,
        reason: "devin: no key",
      });
    }).pipe(Effect.provide(services)),
  );
});
