import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Option, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { Drain } from "../src/Drain.ts";
import { SessionHolds } from "../src/SessionHolds.ts";
import { DrainChanges, fakeGoSession } from "./fakeGoSession.ts";
import { testDatabase } from "./testDatabase.ts";

const services = SessionHolds.layer.pipe(
  Layer.provideMerge(fakeGoSession),
  Layer.provideMerge(Drain.layer),
  Layer.provideMerge(
    Layer.unwrap(
      testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
    ),
  ),
  Layer.provideMerge(BunServices.layer),
);

const reset = Effect.fn("reset")(function* (draining: number, sealed: number) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM drain_sessions`;
  yield* sql`UPDATE drain_state SET draining = ${draining}, sealed = ${sealed}`;
  yield* Ref.set(yield* DrainChanges, 0);
});

const flags = Effect.fn("flags")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ uncounted: number }>`SELECT uncounted FROM drain_sessions ORDER BY id`;
});

const now = "2026-10-05T00:00:00Z";

describe("the slot and drain holds of the agent sessions", () => {
  it.layer(services)((layered) => {
    layered.effect("a session that stops its count is listed, and counts again", () =>
      Effect.gen(function* () {
        yield* reset(0, 0);
        const drain = yield* Drain;
        const holds = yield* SessionHolds;
        yield* drain.track("chat");
        yield* holds.add(1, now, true);

        assert.isTrue(yield* holds.count(1, "uncount"));
        assert.deepStrictEqual(yield* flags(), [{ uncounted: 1 }]);
        assert.deepStrictEqual(yield* holds.uncounted, [1]);

        assert.isTrue(yield* holds.count(1, "count"));
        assert.deepStrictEqual(yield* flags(), [{ uncounted: 0 }]);
        assert.deepStrictEqual(yield* holds.uncounted, []);
        assert.strictEqual(yield* Ref.get(yield* DrainChanges), 2);
        yield* holds.remove(1);
      }),
    );

    layered.effect("a session that must count again after seal stays uncounted", () =>
      Effect.gen(function* () {
        yield* reset(0, 0);
        const drain = yield* Drain;
        const holds = yield* SessionHolds;
        const sql = yield* SqlClient.SqlClient;
        yield* drain.track("chat");
        yield* holds.add(2, now, true);
        yield* holds.count(2, "uncount");
        yield* sql`UPDATE drain_state SET sealed = 1`;

        assert.isFalse(yield* holds.count(2, "count"));
        assert.deepStrictEqual(yield* flags(), [{ uncounted: 1 }]);
        yield* holds.remove(2);
      }),
    );

    layered.effect("the mode draining stops the count only while the drain is on", () =>
      Effect.gen(function* () {
        yield* reset(0, 0);
        const drain = yield* Drain;
        const holds = yield* SessionHolds;
        const sql = yield* SqlClient.SqlClient;
        yield* drain.track("chat");
        yield* holds.add(3, now, true);

        yield* holds.count(3, "draining");
        assert.deepStrictEqual(yield* flags(), [{ uncounted: 0 }]);

        yield* sql`UPDATE drain_state SET draining = 1`;
        yield* holds.count(3, "draining");
        assert.deepStrictEqual(yield* flags(), [{ uncounted: 1 }]);
        yield* holds.remove(3);
      }),
    );

    layered.effect("a Worker is counted from its slot, and remove gives the hold once", () =>
      Effect.gen(function* () {
        const holds = yield* SessionHolds;
        yield* holds.add(4, now, false);
        yield* holds.take(4, 7, true);

        assert.deepStrictEqual(
          yield* holds.remove(4),
          Option.some({
            queuedAt: now,
            ticket: 7,
            tracked: true,
            uncounted: false,
          }),
        );
        assert.isTrue(Option.isNone(yield* holds.remove(4)));
      }),
    );
  });
});
