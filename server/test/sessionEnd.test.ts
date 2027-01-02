import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Context, Effect, FileSystem, Layer, Option, Ref } from "effect";
import { SqlClient } from "effect/sql";
import type { EndSession } from "../src/api/SessionEnd.ts";
import { Drain } from "../src/Drain.ts";
import { GoSocket, GoSocketError } from "../src/GoSocket.ts";
import { SessionEnd } from "../src/SessionEnd.ts";
import { Activity } from "../src/acp/Activity.ts";
import { SessionHolds } from "../src/SessionHolds.ts";
import { SessionTurns } from "../src/SessionTurns.ts";
import { Slots } from "../src/Slots.ts";
import { TranscriptWriter } from "../src/TranscriptWriter.ts";
import { TurnUsage } from "../src/TurnUsage.ts";
import { fakeGoSession } from "./fakeGoSession.ts";
import { testDatabase } from "./testDatabase.ts";

const session = 4;

class Calls extends Context.Service<
  Calls,
  {
    readonly released: Ref.Ref<ReadonlyArray<number>>;
    readonly usageEnds: Ref.Ref<ReadonlyArray<boolean>>;
    readonly hookFails: Ref.Ref<boolean>;
    readonly ended: Ref.Ref<ReadonlyArray<{ readonly session: number; readonly waited: boolean }>>;
  }
>()("test/Calls") {
  static readonly layer = Layer.effect(
    Calls,
    Effect.gen(function* () {
      return {
        released: yield* Ref.make<ReadonlyArray<number>>([]),
        usageEnds: yield* Ref.make<ReadonlyArray<boolean>>([]),
        hookFails: yield* Ref.make(false),
        ended: yield* Ref.make<
          ReadonlyArray<{ readonly session: number; readonly waited: boolean }>
        >([]),
      };
    }),
  );
}

const unused = Effect.die("unused");

const fakeSlots = Layer.effect(
  Slots,
  Effect.gen(function* () {
    const calls = yield* Calls;
    return Slots.of({
      enter: () => unused,
      leave: () => unused,
      take: () => unused,
      release: (ticket) => Ref.update(calls.released, (all) => [...all, ticket]),
      wake: unused,
      wait: () => unused,
      replaceWork: () => unused,
      addWork: () => unused,
      currentWork: unused,
      state: unused,
      removeBinding: () => unused,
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
      end: (request) => Ref.update(calls.usageEnds, (all) => [...all, request.keep]),
      continueSession: () => Effect.void,
      forget: () => Effect.void,
    });
  }),
);

const fakeGoSocket = Layer.effect(
  GoSocket,
  Effect.gen(function* () {
    const calls = yield* Calls;
    return GoSocket.of({
      skillRepository: () => Effect.die("unused"),
      skillNamesEver: () => Effect.die("unused"),
      issueRepository: () => Effect.die("unused"),
      dispatchCiTask: () => Effect.die("unused"),
      startCiImplementer: () => Effect.die("unused"),
      publishCIStops: Effect.void,
      sendOutgoing: () => Effect.die("unused"),
      setCopiedIssueState: () => Effect.die("unused"),
      applyStateLabels: () => Effect.die("unused"),
      addStartedRecord: () => Effect.die("unused"),
      applyLevel: () => Effect.die("unused"),
      setLevel: () => Effect.die("unused"),
      creatorClosed: () => Effect.die("unused"),
      publishRecurringTasks: () => Effect.die("unused"),
      stopWorkstream: () => Effect.die("unused"),
      publishWorkstreams: Effect.void,
      publishPauses: Effect.void,
      publishSwitches: Effect.void,
      wakePoll: Effect.void,
      publishTranscriptRow: () => Effect.void,
      record: () => Effect.void,
      chatMessage: () => Effect.void,
      addReplyMessage: () => Effect.succeed(0),
      appendReplyMessage: () => Effect.void,
      deliver: () => Effect.void,
      sessionEnded: (request) =>
        Ref.get(calls.hookFails).pipe(
          Effect.flatMap((fails) =>
            fails
              ? Effect.fail(new GoSocketError({ message: "no hook" }))
              : Ref.update(calls.ended, (all) => [...all, request]),
          ),
        ),
      agentsMemory: Effect.succeed({ maxes: {}, writing: [] }),
      toolsList: () => Effect.succeed([]),
      toolsCall: () => Effect.succeed({ content: "", isError: false }),
      ghToken: () => Effect.succeed(""),
    });
  }),
);

const services = SessionEnd.layer.pipe(
  Layer.provideMerge(SessionHolds.layer),
  Layer.provideMerge(SessionTurns.layer),
  Layer.provideMerge(fakeGoSession),
  Layer.provideMerge(Drain.layer),
  Layer.provideMerge(TranscriptWriter.layer),
  Layer.provideMerge(fakeSlots),
  Layer.provideMerge(fakeUsage),
  Layer.provideMerge(fakeGoSocket),
  Layer.provideMerge(Calls.layer),
  Layer.provideMerge(
    Layer.unwrap(
      testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
    ),
  ),
  Layer.provideMerge(BunServices.layer),
);

const request = (overrides: Partial<typeof EndSession.Type> = {}): typeof EndSession.Type => ({
  reason: "done",
  keep: false,
  subject: {
    task: 0,
    issue: null,
    workstream: 12,
    organization: "owner",
    repository: "owner/shop",
    role: "implementer",
    harness: "claude-code",
    model: "opus",
    effort: "high",
  },
  scratch: "",
  untrackId: "end-1",
  ...overrides,
});

const open = Effect.fn("open")(function* (queueWait: string | null) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA foreign_keys = ON`;
  yield* sql`DELETE FROM transcript`;
  yield* sql`DELETE FROM sessions`;
  yield* sql`DELETE FROM drain_sessions`;
  yield* sql`DELETE FROM drain_untracks`;
  yield* sql`INSERT INTO sessions (id, role, harness, model, repository, workstream, started_at, queue_reason, queue_wait) VALUES (${session}, 'implementer', 'claude', 'opus', 'owner/shop', 12, '2026-10-05T00:00:00Z', ${queueWait === null ? null : "waits"}, ${queueWait})`;
});

const row = Effect.fn("row")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    endedAt: string | null;
    endReason: string | null;
    queueReason: string | null;
    queueWait: string | null;
  }>`SELECT ended_at AS endedAt, end_reason AS endReason, queue_reason AS queueReason, queue_wait AS queueWait FROM sessions WHERE id = ${session}`;
  return rows[0];
});

const counts = Effect.fn("counts")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ uncounted: number }>`SELECT uncounted FROM drain_sessions ORDER BY id`;
});

describe("the end and the release of the agent sessions", () => {
  it.layer(services)((layered) => {
    layered.effect("the end writes the row, tells Go and releases the slot and the count", () =>
      Effect.gen(function* () {
        yield* open("waiting");
        const drain = yield* Drain;
        yield* drain.track("implementer");
        const holds = yield* SessionHolds;
        yield* holds.add(session, "2026-10-05T00:00:00Z", true);
        yield* holds.take(session, 9, false);
        const calls = yield* Calls;
        yield* Ref.set(calls.released, []);
        yield* Ref.set(calls.ended, []);
        const ending = yield* SessionEnd;

        yield* ending.end(session, request());

        const ended = yield* row();
        assert.strictEqual(ended?.endReason, "done");
        assert.isString(ended?.endedAt);
        assert.isNull(ended?.queueReason);
        assert.isNull(ended?.queueWait);
        assert.deepStrictEqual(yield* Ref.get(calls.released), [9]);
        assert.deepStrictEqual(yield* Ref.get(calls.ended), [{ session, waited: false }]);
        assert.deepStrictEqual(yield* counts(), []);
      }),
    );

    layered.effect("a session that waited for a pause tells Go so", () =>
      Effect.gen(function* () {
        yield* open("paused");
        const calls = yield* Calls;
        yield* Ref.set(calls.ended, []);
        const ending = yield* SessionEnd;

        yield* ending.end(session, request());

        assert.deepStrictEqual(yield* Ref.get(calls.ended), [{ session, waited: true }]);
      }),
    );

    layered.effect("the end releases the uncounted row and keeps a counted row", () =>
      Effect.gen(function* () {
        yield* open(null);
        const drain = yield* Drain;
        yield* drain.track("chat");
        yield* drain.track("judge");
        const holds = yield* SessionHolds;
        yield* holds.add(session, "2026-10-05T00:00:00Z", true);
        yield* holds.count(session, "uncount");
        const ending = yield* SessionEnd;

        yield* ending.end(session, request());

        assert.deepStrictEqual(yield* counts(), [{ uncounted: 0 }]);
      }),
    );

    layered.effect("a repeated end with the same untrack id ends no second count", () =>
      Effect.gen(function* () {
        yield* open(null);
        const drain = yield* Drain;
        yield* drain.track("chat");
        yield* drain.track("judge");
        const holds = yield* SessionHolds;
        yield* holds.add(session, "2026-10-05T00:00:00Z", true);
        const ending = yield* SessionEnd;

        yield* ending.end(session, request());
        yield* ending.end(session, request());

        assert.strictEqual((yield* counts()).length, 1);
      }),
    );

    layered.effect("the end passes keep to the usage and removes the scratch directory", () =>
      Effect.gen(function* () {
        yield* open(null);
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(`${directory}/notes.txt`, "x");
        const calls = yield* Calls;
        yield* Ref.set(calls.usageEnds, []);
        const ending = yield* SessionEnd;

        yield* ending.end(session, request({ keep: true, scratch: directory }));

        assert.deepStrictEqual(yield* Ref.get(calls.usageEnds), [true]);
        assert.isFalse(yield* fs.exists(directory));
      }),
    );

    layered.effect("the end releases the turn state, and a kept end keeps it", () =>
      Effect.gen(function* () {
        yield* open(null);
        const turns = yield* SessionTurns;
        const ending = yield* SessionEnd;
        yield* turns.open(session, new Activity());

        yield* ending.end(session, request({ keep: true }));
        assert.isTrue(Option.isSome(yield* turns.find(session)));

        yield* ending.end(session, request({ untrackId: "end-2" }));
        assert.isTrue(Option.isNone(yield* turns.find(session)));
      }),
    );

    layered.effect("a failed scratch removal fails the end and still releases the slot", () =>
      Effect.gen(function* () {
        yield* open(null);
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped();
        const file = `${directory}/file`;
        yield* fs.writeFileString(file, "x");
        const calls = yield* Calls;
        yield* Ref.set(calls.released, []);
        const holds = yield* SessionHolds;
        yield* holds.add(session, "2026-10-05T00:00:00Z", false);
        yield* holds.take(session, 3, false);
        const ending = yield* SessionEnd;

        const failure = yield* Effect.flip(
          ending.end(session, request({ scratch: `${file}/inside` })),
        );

        assert.strictEqual(failure._tag, "SessionEndFailed");
        assert.deepStrictEqual(yield* Ref.get(calls.released), [3]);
        assert.isNull((yield* row())?.endedAt);
      }),
    );

    layered.effect("a failed hook fails the end of a kept session and releases the slot", () =>
      Effect.gen(function* () {
        yield* open(null);
        const calls = yield* Calls;
        yield* Ref.set(calls.released, []);
        yield* Ref.set(calls.hookFails, true);
        const holds = yield* SessionHolds;
        yield* holds.add(session, "2026-10-05T00:00:00Z", false);
        yield* holds.take(session, 5, false);
        const ending = yield* SessionEnd;

        const failure = yield* Effect.flip(ending.end(session, request({ keep: true }))).pipe(
          Effect.ensuring(Ref.set(calls.hookFails, false)),
        );

        assert.strictEqual(failure._tag, "SessionEndFailed");
        assert.deepStrictEqual(yield* Ref.get(calls.released), [5]);
      }),
    );

    layered.effect("fail adds the error row and ends the session with the reason failed", () =>
      Effect.gen(function* () {
        yield* open(null);
        const sql = yield* SqlClient.SqlClient;
        const ending = yield* SessionEnd;

        yield* ending.fail(session, { ...request({ reason: "ignored" }), error: "no tools" });

        assert.strictEqual((yield* row())?.endReason, "failed");
        const rows = yield* sql<{
          kind: string;
          json: string;
        }>`SELECT kind, json FROM transcript WHERE session = ${session}`;
        assert.deepStrictEqual(rows, [{ kind: "error", json: '{"message":"no tools"}' }]);
      }),
    );
  });
});
