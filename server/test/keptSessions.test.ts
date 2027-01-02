import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Context, DateTime, Effect, Layer, Option, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { AcpRunner } from "../src/AcpRunner.ts";
import { GoSession } from "../src/GoSession.ts";
import { KeptSessions } from "../src/KeptSessions.ts";
import { McpHost } from "../src/McpHost.ts";
import { TurnUsage } from "../src/TurnUsage.ts";
import { testDatabase } from "./testDatabase.ts";

class Calls extends Context.Service<
  Calls,
  {
    readonly closed: Ref.Ref<ReadonlyArray<string>>;
    readonly keys: Ref.Ref<ReadonlyArray<string>>;
    readonly forgotten: Ref.Ref<ReadonlyArray<number>>;
    readonly published: Ref.Ref<ReadonlyArray<number>>;
    readonly dead: Ref.Ref<ReadonlyArray<string>>;
  }
>()("test/Calls") {
  static readonly layer = Layer.effect(
    Calls,
    Effect.gen(function* () {
      return {
        closed: yield* Ref.make<ReadonlyArray<string>>([]),
        keys: yield* Ref.make<ReadonlyArray<string>>([]),
        forgotten: yield* Ref.make<ReadonlyArray<number>>([]),
        published: yield* Ref.make<ReadonlyArray<number>>([]),
        dead: yield* Ref.make<ReadonlyArray<string>>([]),
      };
    }),
  );
}

const unused = Effect.die("unused");

const fakeRunner = Layer.effect(
  AcpRunner,
  Effect.gen(function* () {
    const calls = yield* Calls;
    return AcpRunner.of({
      start: () => unused,
      configure: () => unused,
      prompt: () => unused,
      steer: () => unused,
      cancel: () => unused,
      probe: () => unused,
      access: () => unused,
      sessionInfo: () => unused,
      updates: () => unused,
      move: () => unused,
      events: () => unused,
      close: (id) => Ref.update(calls.closed, (all) => [...all, id]),
      alive: (id) => Ref.get(calls.dead).pipe(Effect.map((dead) => !dead.includes(id))),
    });
  }),
);

const fakeHost = Layer.effect(
  McpHost,
  Effect.gen(function* () {
    const calls = yield* Calls;
    return McpHost.of({
      openPorts: () => unused,
      closeKey: (key) => Ref.update(calls.keys, (all) => [...all, key]),
      openKey: () => unused,
      setCaller: () => unused,
      waitListed: () => unused,
      handleMcp: () => unused,
      handleGhToken: () => unused,
      handlePorts: () => unused,
    });
  }),
);

const fakeUsage = Layer.effect(
  TurnUsage,
  Effect.gen(function* () {
    const calls = yield* Calls;
    return TurnUsage.of({
      startTurn: () => Effect.void,
      update: () => Effect.void,
      endTurn: () => Effect.void,
      end: () => Effect.void,
      continueSession: () => Effect.void,
      forget: (session) => Ref.update(calls.forgotten, (all) => [...all, session]),
    });
  }),
);

const fakeGo = Layer.effect(
  GoSession,
  Effect.gen(function* () {
    const calls = yield* Calls;
    return GoSession.of({
      pauseSession: () => unused,
      movesOnPause: () => unused,
      pauseRoles: unused,
      pauseShown: () => unused,
      auth: () => unused,
      drainChanged: unused,
      slotStart: () => unused,
      slotInputs: () => unused,
      slotWait: () => unused,
      slotTaken: () => unused,
      publishNode: (session) => Ref.update(calls.published, (all) => [...all, session]),
      openInputs: () => unused,
      leadEvent: () => unused,
      leadEventId: () => unused,
    });
  }),
);

const services = KeptSessions.layer.pipe(
  Layer.provideMerge(fakeRunner),
  Layer.provideMerge(fakeHost),
  Layer.provideMerge(fakeUsage),
  Layer.provideMerge(fakeGo),
  Layer.provideMerge(Calls.layer),
  Layer.provideMerge(
    Layer.unwrap(
      testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
    ),
  ),
  Layer.provideMerge(BunServices.layer),
);

const start = DateTime.makeUnsafe("2026-10-05T10:00:00Z");
const minutes = (count: number) => DateTime.add(start, { minutes: count });

const keepRequest = (
  task: number,
  overrides: Partial<{ session: string; binding: string; level: string; row: number }> = {},
) => ({
  task,
  row: task * 10,
  session: `acp-${task}`,
  key: `key-${task}`,
  binding: "claude opus",
  level: "role",
  state: `state-${task}`,
  now: start,
  ...overrides,
});

const tableRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    readonly task: number;
    readonly session: number;
    readonly until: string;
  }>`SELECT task_id AS task, session, kept_until AS until FROM kept_sessions ORDER BY task_id`;
});

const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const calls = yield* Calls;
  const kept = yield* KeptSessions;
  yield* kept.closeAll;
  yield* sql`DELETE FROM kept_sessions`;
  yield* Ref.set(calls.closed, []);
  yield* Ref.set(calls.keys, []);
  yield* Ref.set(calls.forgotten, []);
  yield* Ref.set(calls.published, []);
  yield* Ref.set(calls.dead, []);
  return { kept, calls };
});

describe("the kept agent sessions", () => {
  it.layer(services)((layered) => {
    layered.effect("a keep stores the row and the end of the keep time", () =>
      Effect.gen(function* () {
        const { kept, calls } = yield* reset;

        yield* kept.keep(keepRequest(1));

        assert.deepStrictEqual(yield* tableRows, [
          { task: 1, session: 10, until: "2026-10-05T11:00:00.000Z" },
        ]);
        assert.deepStrictEqual(yield* Ref.get(calls.published), [10]);
      }),
    );

    layered.effect("a second keep for the task closes the earlier session", () =>
      Effect.gen(function* () {
        const { kept, calls } = yield* reset;
        yield* kept.keep(keepRequest(1));

        yield* kept.keep(keepRequest(1, { row: 11, session: "acp-1b" }));

        assert.deepStrictEqual(yield* Ref.get(calls.closed), ["acp-1"]);
        assert.deepStrictEqual(yield* Ref.get(calls.keys), ["key-1"]);
        assert.deepStrictEqual(yield* Ref.get(calls.forgotten), [10]);
        assert.deepStrictEqual(
          (yield* tableRows).map((row) => row.session),
          [11],
        );
      }),
    );

    layered.effect("a take gives the session and its state, and removes it", () =>
      Effect.gen(function* () {
        const { kept, calls } = yield* reset;
        yield* kept.keep(keepRequest(1));

        const taken = yield* kept.take(1, "claude opus", minutes(59));

        assert.deepStrictEqual(Option.getOrNull(taken), {
          row: 10,
          session: "acp-1",
          key: "key-1",
          state: "state-1",
        });
        assert.deepStrictEqual(yield* tableRows, []);
        assert.deepStrictEqual(yield* Ref.get(calls.closed), []);
        assert.isTrue(Option.isNone(yield* kept.take(1, "claude opus", minutes(59))));
      }),
    );

    layered.effect("a take closes the session after the keep time", () =>
      Effect.gen(function* () {
        const { kept, calls } = yield* reset;
        yield* kept.keep(keepRequest(1));

        const taken = yield* kept.take(1, "claude opus", minutes(60));

        assert.isTrue(Option.isNone(taken));
        assert.deepStrictEqual(yield* Ref.get(calls.closed), ["acp-1"]);
        assert.deepStrictEqual(yield* tableRows, []);
      }),
    );

    layered.effect("a take closes the session when its process ended", () =>
      Effect.gen(function* () {
        const { kept, calls } = yield* reset;
        yield* kept.keep(keepRequest(1));
        yield* Ref.set(calls.dead, ["acp-1"]);

        assert.isTrue(Option.isNone(yield* kept.take(1, "claude opus", minutes(1))));
        assert.deepStrictEqual(yield* Ref.get(calls.closed), ["acp-1"]);
      }),
    );

    layered.effect("a take with another binding closes the session", () =>
      Effect.gen(function* () {
        const { kept, calls } = yield* reset;
        yield* kept.keep(keepRequest(1));

        assert.isTrue(Option.isNone(yield* kept.take(1, "claude sonnet", minutes(1))));
        assert.deepStrictEqual(yield* Ref.get(calls.closed), ["acp-1"]);
        assert.deepStrictEqual(yield* Ref.get(calls.keys), ["key-1"]);
      }),
    );

    layered.effect("the binding is given only for a session that follows the Role", () =>
      Effect.gen(function* () {
        const { kept } = yield* reset;
        yield* kept.keep(keepRequest(1));
        yield* kept.keep(keepRequest(2, { level: "task" }));

        assert.deepStrictEqual(Option.getOrNull(yield* kept.binding(1)), "claude opus");
        assert.isTrue(Option.isNone(yield* kept.binding(2)));
        assert.isTrue(Option.isNone(yield* kept.binding(3)));
      }),
    );

    layered.effect("a close of the task closes its session", () =>
      Effect.gen(function* () {
        const { kept, calls } = yield* reset;
        yield* kept.keep(keepRequest(1));

        yield* kept.close(1);
        yield* kept.close(1);

        assert.deepStrictEqual(yield* Ref.get(calls.closed), ["acp-1"]);
        assert.deepStrictEqual(yield* tableRows, []);
      }),
    );

    layered.effect("a stale close keeps the sessions of the list and of other levels", () =>
      Effect.gen(function* () {
        const { kept, calls } = yield* reset;
        yield* kept.keep(keepRequest(1));
        yield* kept.keep(keepRequest(2, { binding: "claude sonnet" }));
        yield* kept.keep(keepRequest(3, { binding: "claude sonnet", level: "workstream" }));

        yield* kept.closeStale(["claude opus"]);

        assert.deepStrictEqual(yield* Ref.get(calls.closed), ["acp-2"]);
        assert.deepStrictEqual(
          (yield* tableRows).map((row) => row.task),
          [1, 3],
        );
      }),
    );

    layered.effect("the close of all sessions closes each one", () =>
      Effect.gen(function* () {
        const { kept, calls } = yield* reset;
        yield* kept.keep(keepRequest(1));
        yield* kept.keep(keepRequest(2));

        yield* kept.closeAll;

        assert.deepStrictEqual((yield* Ref.get(calls.closed)).toSorted(), ["acp-1", "acp-2"]);
        assert.deepStrictEqual(yield* tableRows, []);
      }),
    );

    layered.effect(
      "an expire closes the sessions after the keep time and with an ended process",
      () =>
        Effect.gen(function* () {
          const { kept, calls } = yield* reset;
          yield* kept.keep(keepRequest(1));
          yield* kept.keep(keepRequest(2, { binding: "claude sonnet" }));
          yield* kept.keep({ ...keepRequest(3), now: minutes(30) });
          yield* Ref.set(calls.dead, ["acp-2"]);

          yield* kept.expire(minutes(61));

          assert.deepStrictEqual((yield* Ref.get(calls.closed)).toSorted(), ["acp-1", "acp-2"]);
          assert.deepStrictEqual(
            (yield* tableRows).map((row) => row.task),
            [3],
          );
        }),
    );
  });
});
