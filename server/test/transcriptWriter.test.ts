import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Context, Effect, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { GoSocket } from "../src/GoSocket.ts";
import { TranscriptWriter } from "../src/TranscriptWriter.ts";
import { testDatabase } from "./testDatabase.ts";

const session = 4;

class PublishedRows extends Context.Service<
  PublishedRows,
  Ref.Ref<ReadonlyArray<{ readonly id: number; readonly folded: boolean }>>
>()("test/PublishedRows") {
  static readonly layer = Layer.effect(
    PublishedRows,
    Ref.make<ReadonlyArray<{ readonly id: number; readonly folded: boolean }>>([]),
  );
}

const fakeGoSocket = Layer.effect(
  GoSocket,
  Effect.gen(function* () {
    const published = yield* PublishedRows;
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
      publishTranscriptRow: (row, folded) =>
        Ref.update(published, (all) => [...all, { id: row.id, folded }]),
      record: () => Effect.void,
      chatMessage: () => Effect.void,
      addReplyMessage: () => Effect.succeed(0),
      appendReplyMessage: () => Effect.void,
      deliver: () => Effect.void,
      sessionEnded: () => Effect.void,
      agentsMemory: Effect.succeed({ maxes: {}, writing: [] }),
      toolsList: () => Effect.succeed([]),
      toolsCall: () => Effect.succeed({ content: "", isError: false }),
      ghToken: () => Effect.succeed(""),
    });
  }),
);

const services = TranscriptWriter.layer.pipe(
  Layer.provideMerge(fakeGoSocket),
  Layer.provideMerge(PublishedRows.layer),
  Layer.provideMerge(
    Layer.unwrap(
      testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
    ),
  ),
  Layer.provideMerge(BunServices.layer),
);

const prepare = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA foreign_keys = ON`;
  yield* sql`INSERT INTO sessions (id, role, harness, model, repository, workstream, started_at) VALUES (${session}, 'implementer', 'claude', 'opus', 'owner/shop', 12, '2026-10-05T00:00:00Z')`;
});

const chunk = (kind: string, text: string) => ({
  sessionId: "s",
  update: { sessionUpdate: kind, content: { type: "text", text } },
});

const rows = Effect.fn("rows")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    readonly id: number;
    readonly kind: string;
    readonly json: string;
  }>`SELECT id, kind, json FROM transcript WHERE session = ${session} ORDER BY id`;
});

describe("the Transcript writer", () => {
  it.effect("joins the chunks of one kind in one row and publishes the changed row", () =>
    Effect.gen(function* () {
      yield* prepare;
      const writer = yield* TranscriptWriter;

      const first = yield* writer.update(session, chunk("agent_message_chunk", "Hello"));
      const second = yield* writer.update(session, chunk("agent_message_chunk", " world"));

      assert.deepStrictEqual([first, second], ["Hello", "Hello world"]);
      const stored = yield* rows();
      assert.strictEqual(stored.length, 1);
      assert.strictEqual(
        stored[0]?.json,
        '{"sessionId":"s","update":{"content":{"text":"Hello world","type":"text"},"sessionUpdate":"agent_message_chunk"}}',
      );
      const published = yield* Ref.get(yield* PublishedRows);
      assert.deepStrictEqual(published, [
        { id: stored[0]?.id, folded: false },
        { id: stored[0]?.id, folded: false },
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("starts a new row for another kind of chunk, and after a prompt row", () =>
    Effect.gen(function* () {
      yield* prepare;
      const writer = yield* TranscriptWriter;

      yield* writer.update(session, chunk("agent_message_chunk", "a"));
      const thought = yield* writer.update(session, chunk("agent_thought_chunk", "b"));
      yield* writer.add(session, "prompt", '{"text":"next"}', false);
      const after = yield* writer.update(session, chunk("agent_thought_chunk", "c"));

      assert.deepStrictEqual([thought, after], ["b", "c"]);
      assert.deepStrictEqual(
        (yield* rows()).map((row) => row.kind),
        ["update", "update", "prompt", "update"],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("keeps the chunk across a note row, and gives no chunk text for another update", () =>
    Effect.gen(function* () {
      yield* prepare;
      const writer = yield* TranscriptWriter;

      yield* writer.update(session, chunk("agent_message_chunk", "a"));
      yield* writer.note(session, "waiting");
      const joined = yield* writer.update(session, chunk("agent_message_chunk", "b"));
      const call = yield* writer.update(session, {
        sessionId: "s",
        update: { sessionUpdate: "tool_call", toolCallId: "1" },
      });

      assert.strictEqual(joined, "ab");
      assert.strictEqual(call, "");
      assert.deepStrictEqual(
        (yield* rows()).map((row) => row.kind),
        ["update", "check", "update"],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("drops the raw output of a tool call update and the list of commands", () =>
    Effect.gen(function* () {
      yield* prepare;
      const writer = yield* TranscriptWriter;

      yield* writer.update(session, {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "1",
          rawOutput: "big",
          content: [],
          _meta: { claudeCode: { toolName: "Bash", toolResponse: "big" } },
        },
      });
      yield* writer.update(session, {
        sessionId: "s",
        update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "x" }] },
      });

      assert.deepStrictEqual(
        (yield* rows()).map((row) => row.json),
        [
          '{"sessionId":"s","update":{"_meta":{"claudeCode":{"toolName":"Bash"}},"content":[],"sessionUpdate":"tool_call_update","toolCallId":"1"}}',
          '{"sessionId":"s","update":{"sessionUpdate":"available_commands_update"}}',
        ],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("keeps the key order of an update of an unknown kind", () =>
    Effect.gen(function* () {
      yield* prepare;
      const writer = yield* TranscriptWriter;

      yield* writer.update(session, {
        sessionId: "s",
        update: { sessionUpdate: "next", b: 1, a: [2.5] },
      });

      assert.deepStrictEqual(
        (yield* rows()).map((row) => row.json),
        ['{"sessionId":"s","update":{"sessionUpdate":"next","b":1,"a":[2.5]}}'],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("publishes the folded flag of a row, and adds the note and the prompt of a check", () =>
    Effect.gen(function* () {
      yield* prepare;
      const writer = yield* TranscriptWriter;

      yield* writer.add(session, "prompt", '{"text":"first"}', true);
      yield* writer.check(session, "Mobius asks.", "State?");

      const stored = yield* rows();
      assert.deepStrictEqual(
        stored.map((row) => [row.kind, row.json]),
        [
          ["prompt", '{"text":"first"}'],
          ["check", '{"text":"Mobius asks."}'],
          ["prompt", '{"check":true,"text":"State?"}'],
        ],
      );
      assert.deepStrictEqual(
        (yield* Ref.get(yield* PublishedRows)).map((row) => row.folded),
        [true, false, false],
      );
    }).pipe(Effect.provide(services)),
  );
});
