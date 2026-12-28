import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { Drain } from "../src/Drain.ts";
import { testDatabase } from "./testDatabase.ts";

const services = Drain.layer.pipe(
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
  yield* sql`DELETE FROM drain_untracks`;
  yield* sql`UPDATE drain_state SET draining = ${draining}, sealed = ${sealed}`;
});

const roles = Effect.fn("roles")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ role: string }>`SELECT role FROM drain_sessions ORDER BY role`;
});

describe("the drain tracking of the agent sessions", () => {
  it.layer(services)((layered) => {
    layered.effect("a drain that is off counts a tracked and a tried session", () =>
      Effect.gen(function* () {
        yield* reset(0, 0);
        const drain = yield* Drain;
        assert.isTrue(yield* drain.tryTrack("judge"));
        assert.isTrue(yield* drain.track("chat"));
        assert.deepStrictEqual(yield* roles(), [{ role: "chat" }, { role: "judge" }]);
      }),
    );

    layered.effect("a drain that is on refuses tryTrack and counts track", () =>
      Effect.gen(function* () {
        yield* reset(1, 0);
        const drain = yield* Drain;
        assert.isFalse(yield* drain.tryTrack("judge"));
        assert.isTrue(yield* drain.track("chat"));
        assert.deepStrictEqual(yield* roles(), [{ role: "chat" }]);
      }),
    );

    layered.effect("a sealed drain refuses track and tryTrack", () =>
      Effect.gen(function* () {
        yield* reset(1, 1);
        const drain = yield* Drain;
        assert.isFalse(yield* drain.track("chat"));
        assert.isFalse(yield* drain.tryTrack("chat"));
        assert.deepStrictEqual(yield* roles(), []);
      }),
    );

    layered.effect("untrack removes one counted row and keeps an uncounted row", () =>
      Effect.gen(function* () {
        yield* reset(0, 0);
        const sql = yield* SqlClient.SqlClient;
        const drain = yield* Drain;
        yield* drain.track("chat");
        yield* drain.track("judge");
        yield* sql`UPDATE drain_sessions SET uncounted = 1 WHERE role = 'judge'`;
        yield* drain.untrack("a", false);
        yield* drain.untrack("b", false);
        assert.deepStrictEqual(yield* roles(), [{ role: "judge" }]);
      }),
    );

    layered.effect("a repeated untrack request with the same id removes no second row", () =>
      Effect.gen(function* () {
        yield* reset(0, 0);
        const drain = yield* Drain;
        yield* drain.track("chat");
        yield* drain.track("judge");
        yield* drain.untrack("same", false);
        yield* drain.untrack("same", false);
        assert.strictEqual((yield* roles()).length, 1);
      }),
    );

    layered.effect("the start of the process removes the rows of the sessions that Bun held", () =>
      Effect.gen(function* () {
        yield* reset(0, 0);
        const drain = yield* Drain;
        yield* drain.track("chat");
        yield* drain.track("implementer", true);
        yield* Effect.void.pipe(Effect.provide(Layer.fresh(Drain.layer)));
        assert.deepStrictEqual(yield* roles(), [{ role: "chat" }]);
      }),
    );
  });
});
