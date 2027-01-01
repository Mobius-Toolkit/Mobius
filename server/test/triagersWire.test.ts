import { assert, layer } from "@effect/vitest";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { Effect, Schedule, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { baseRoles, TestServer } from "./testServer.ts";
import { agentServer, post } from "./sessionKit.ts";

const issue = { repository: "owner/shop", number: 71 };

const Session = Schema.Struct({
  id: Schema.Int,
  role: Schema.String,
  issue: Schema.NullOr(Schema.Int),
  endReason: Schema.NullOr(Schema.String),
});

const sessions = Effect.gen(function* () {
  const server = yield* TestServer;
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql`SELECT id, role, issue, end_reason AS endReason
                            FROM sessions WHERE role = 'triager' ORDER BY id`;
    return yield* Schema.decodeUnknownEffect(Schema.Array(Session))(rows);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));
});

const turns = Effect.gen(function* () {
  const server = yield* TestServer;
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql`SELECT issue FROM triager_turns WHERE repository = ${issue.repository}`;
    return yield* Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ issue: Schema.Int })))(
      rows,
    );
  }).pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));
});

const waitFor = Effect.fn("waitFor")(function* <E, R>(condition: Effect.Effect<boolean, E, R>) {
  return yield* condition.pipe(
    Effect.repeat({ schedule: Schedule.spaced("50 millis"), while: (done) => !done }),
    Effect.timeout("20 seconds"),
  );
});

const triagerCalls = Effect.gen(function* () {
  const server = yield* TestServer;
  return server.go.triagers;
});

// A dsh session needs no tools/list of the fake agent.
const roles = JSON.stringify(
  baseRoles.map((role) => ({ ...role, harness: "dsh", model: "sonnet", effort: "high" })),
);

layer(agentServer({ MOBIUS_ROLES: roles }), { excludeTestServices: true })(
  "the Triager routes of the Bun process",
  (it) => {
    it.effect(
      "a restart runs a session that gives its reply to the Go host, ends it as done and ends the turn",
      () =>
        Effect.gen(function* () {
          yield* post("/internal/triagers/restart", issue);
          yield* waitFor(turns.pipe(Effect.map((held) => held.length === 0)));
          const [triager] = yield* sessions;
          assert.strictEqual(triager?.issue, issue.number);
          assert.strictEqual(triager?.endReason, "done");
          const calls = yield* triagerCalls;
          assert.deepStrictEqual(
            calls.map((call) => call.route),
            ["register", "prepare", "finish"],
          );
          const finished = yield* Schema.decodeUnknownEffect(
            Schema.Struct({ repository: Schema.String, number: Schema.Int, text: Schema.String }),
          )(calls[2]?.body);
          assert.deepStrictEqual(
            { repository: finished.repository, number: finished.number },
            issue,
          );
          assert.include(finished.text, "; permission ");
        }),
    );
  },
);

layer(agentServer({ MOBIUS_ROLES: roles, MOBIUS_FAKE_PROMPT_HANG: "1" }), {
  excludeTestServices: true,
})("a stop of a Triager", (it) => {
  it.effect("ends its session as stopped, ends its turn and gives no comment", () =>
    Effect.gen(function* () {
      yield* post("/internal/triagers/restart", issue);
      yield* waitFor(triagerCalls.pipe(Effect.map((calls) => calls.length === 2)));
      assert.lengthOf(yield* turns, 1);

      yield* post("/internal/triagers/stop", issue);

      yield* waitFor(sessions.pipe(Effect.map(([triager]) => triager?.endReason === "stopped")));
      assert.lengthOf(yield* turns, 0);
      assert.deepStrictEqual(
        (yield* triagerCalls).map((call) => call.route),
        ["register", "prepare"],
      );
    }),
  );
});
