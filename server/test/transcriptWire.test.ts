import { SqliteClient } from "@effect/sql-sqlite-bun";
import { BunServices } from "@effect/platform-bun";
import { assert, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { HttpClientResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { TranscriptPage } from "../src/api/Agents.ts";
import { TestServer, testServer } from "./testServer.ts";

// The times are in the format that the Rust version writes into each time column.
const rustTimes = [
  "2026-10-04T10:00:00Z",
  "2026-10-04T10:00:01.5Z",
  "2026-10-04T10:00:02.123456789Z",
];

const longSession = 1;
const timesSession = 2;
const imageSession = 3;
const rows = 250;

const image = JSON.stringify({
  update: {
    sessionUpdate: "tool_call_update",
    toolCallId: "1",
    content: [
      { type: "content", content: { type: "image", mimeType: "image/png", data: "AAAABBBBCCCC" } },
    ],
  },
});
const text = JSON.stringify({
  update: {
    sessionUpdate: "tool_call_update",
    toolCallId: "2",
    content: [{ type: "content", content: { type: "text", text: "done" } }],
  },
});

const Seeded = Layer.effect(
  TestServer,
  Effect.gen(function* () {
    const server = yield* testServer;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* Effect.forEach(
        [longSession, timesSession, imageSession],
        (id) =>
          sql.unsafe(
            `INSERT INTO sessions (id, role, harness, model, organization, repository, workstream_repository, workstream, started_at)
             VALUES (${id}, 'lead_chat', 'claude-code', 'opus', 'owner', 'owner/shop', 'owner/shop', 12, '${rustTimes[0]}')`,
          ),
        { discard: true },
      );
      const add = (session: number, time: string, kind: string, json: string) =>
        sql`INSERT INTO transcript (session, time, kind, json) VALUES (${session}, ${time}, ${kind}, ${json})`;
      yield* add(longSession, rustTimes[0], "prompt", '{"text":"You are the Lead."}');
      yield* Effect.forEach(
        Array.from({ length: rows - 1 }, (_, index) => index),
        (index) =>
          add(longSession, rustTimes[0], "check", JSON.stringify({ text: `row ${index}` })),
        { discard: true },
      );
      yield* Effect.forEach(
        rustTimes,
        (time) => add(timesSession, time, "prompt", '{"text":"Plan"}'),
        {
          discard: true,
        },
      );
      yield* add(imageSession, rustTimes[0], "update", image);
      yield* add(imageSession, rustTimes[0], "update", text);
    }).pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));
    return server;
  }),
).pipe(Layer.provide(BunServices.layer));

const Body = Schema.Struct({ data: TranscriptPage });
const ErrorBody = Schema.Struct({ error: Schema.String });

// The layer waits for a real process, so it runs with the real clock.
layer(Seeded, { excludeTestServices: true })("the transcript route of the Bun process", (it) => {
  const page = Effect.fn("page")(function* (session: number, before?: number) {
    const server = yield* TestServer;
    const query = before === undefined ? "" : `?before=${before}`;
    const response = yield* server.client.get(`/api/agents/${session}/transcript${query}`);
    assert.strictEqual(response.status, 200);
    return (yield* HttpClientResponse.schemaBodyJson(Body)(response)).data;
  });

  it.effect("gives pages of 100 lines from the newest and tells if older rows exist", () =>
    Effect.gen(function* () {
      const newest = yield* page(longSession);
      const middle = yield* page(longSession, newest.lines[0].id);
      const oldest = yield* page(longSession, middle.lines[0].id);

      assert.deepStrictEqual(
        [newest.lines.length, middle.lines.length, oldest.lines.length],
        [100, 100, 50],
      );
      assert.deepStrictEqual([newest.older, middle.older, oldest.older], [true, true, false]);
      const ids = [oldest, middle, newest].flatMap((each) => each.lines.map((line) => line.id));
      assert.strictEqual(ids.length, rows);
      ids.forEach((id, index) => {
        if (index > 0) {
          assert.isTrue(id > ids[index - 1]);
        }
      });
    }),
  );

  it.effect("gives the newest page for a before of 0 and no lines for a session with no rows", () =>
    Effect.gen(function* () {
      const newest = yield* page(longSession);
      const zero = yield* page(longSession, 0);
      const none = yield* page(99);
      assert.deepStrictEqual(zero, newest);
      assert.deepStrictEqual(none, { lines: [], older: false });
    }),
  );

  it.effect("folds the first prompt only on the older page that has it", () =>
    Effect.gen(function* () {
      const newest = yield* page(longSession);
      const middle = yield* page(longSession, newest.lines[0].id);
      const oldest = yield* page(longSession, middle.lines[0].id);

      assert.isFalse([...newest.lines, ...middle.lines].some((line) => line.folded));
      assert.deepStrictEqual(
        oldest.lines.filter((line) => line.folded).map((line) => [line.kind, line.text]),
        [["prompt", "You are the Lead."]],
      );
    }),
  );

  it.effect("gives each time as it is stored, in the three formats of the Rust version", () =>
    Effect.gen(function* () {
      const { lines } = yield* page(timesSession);
      assert.deepStrictEqual(
        lines.map((line) => line.time),
        rustTimes,
      );
    }),
  );

  it.effect("gives the lines of a page with no image data in raw", () =>
    Effect.gen(function* () {
      const { lines } = yield* page(imageSession);
      const [imageLine, textLine] = lines;
      assert.strictEqual(lines.length, 2);
      assert.isFalse(imageLine.raw.includes("AAAABBBBCCCC"));
      assert.isTrue(imageLine.raw.includes('"data":"<12 bytes>"'));
      assert.isTrue(imageLine.raw.includes('"mimeType":"image/png"'));
      assert.strictEqual(textLine.raw, text);
    }),
  );

  it.effect("answers an id that is not a number with 400 and the error message", () =>
    Effect.gen(function* () {
      const server = yield* TestServer;
      const response = yield* server.client.get("/api/agents/first/transcript");
      const body = yield* HttpClientResponse.schemaBodyJson(ErrorBody)(response);
      assert.strictEqual(response.status, 400);
      assert.notStrictEqual(body.error, "");
    }),
  );
});
