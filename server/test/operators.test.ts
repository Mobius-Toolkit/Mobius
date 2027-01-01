import { assert, layer } from "@effect/vitest";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { Effect, Schedule, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { HttpClientResponse } from "effect/http";
import { StartedOperator, type StartOperator } from "../src/api/Operators.ts";
import { baseRoles, TestServer } from "./testServer.ts";
import { agentServer, post, workDirectory } from "./sessionKit.ts";

const settings = (dataDir: string): typeof StartOperator.Type.settings => ({
  dataDir,
  agentsAddr: "127.0.0.1:1",
  toolsTimeout: 200,
  startTimeout: 30_000,
  maxRestarts: 0,
  limits: {
    hangTimeout: 900_000,
    backgroundTimeout: 3_600_000,
    absorbTimeout: 30_000,
    startTimeout: 30_000,
    maxRetries: 3,
  },
  texts: { retry: "Retry.", hangFor: "15m0s", backgroundFor: "1h0m0s", absorbFor: "30s" },
  detailsPrefix: "New details.\n\n",
  wait: { prompt: "Wait.", interval: 300_000, timeout: 3_600_000, note: "Wait ended." },
});

const startBody = (dataDir: string, workstream = 12): typeof StartOperator.Type => ({
  caller: { organization: "owner", repository: "owner/shop", workstream, parent: 1 },
  text: "Update the listings.",
  directory: "# Directory of the recurring task\n\n/tmp/recurring\n\n",
  settings: settings(dataDir),
});

const start = Effect.fn("start")(function* (body: typeof StartOperator.Type) {
  const response = yield* post("/internal/operators/start", body);
  return yield* HttpClientResponse.schemaBodyJson(StartedOperator)(response);
});

const message = Effect.fn("message")(function* (body: object) {
  const response = yield* post("/internal/operators/message", body);
  return yield* HttpClientResponse.schemaBodyJson(Schema.Struct({ found: Schema.Boolean }))(
    response,
  ).pipe(Effect.map((answer) => answer.found));
});

const Ended = Schema.Struct({ endReason: Schema.NullOr(Schema.String) });

const endReason = (row: number) =>
  Effect.gen(function* () {
    const server = yield* TestServer;
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql`SELECT end_reason AS endReason FROM sessions WHERE id = ${row}`;
      return yield* Schema.decodeUnknownEffect(Schema.Array(Ended))(rows);
    }).pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));
  }).pipe(Effect.map((rows) => rows[0]?.endReason ?? null));

const waitFor = Effect.fn("waitFor")(function* <E, R>(condition: Effect.Effect<boolean, E, R>) {
  return yield* condition.pipe(
    Effect.repeat({ schedule: Schedule.spaced("50 millis"), while: (done) => !done }),
    Effect.timeout("20 seconds"),
  );
});

const operatorCalls = (route: string) =>
  Effect.gen(function* () {
    const server = yield* TestServer;
    return server.go.operators.filter((call) => call.route === route);
  });

const selectServer = Effect.gen(function* () {
  const server = yield* TestServer;
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO mcp_servers (id, organization, name, kind, url, headers, command, args, env, updated_at) VALUES (41, 'owner', 'files', 'stdio', '', '[]', 'files-server', '["--root","/data"]', '[{"name":"KEY","value":"env-secret"}]', '2026-12-01T10:00:00Z')`;
    yield* sql`INSERT INTO workstream_mcp_servers (repository, workstream, server) VALUES ('owner/shop', 12, 41)`;
  }).pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));
});

// A dsh session needs no tools/list of the fake agent.
const roles = JSON.stringify(
  baseRoles.map((role) => ({ ...role, harness: "dsh", model: "sonnet", effort: "high" })),
);

layer(agentServer({ MOBIUS_ROLES: roles }), { excludeTestServices: true })(
  "the Operator routes of the Bun process",
  (it) => {
    it.effect(
      "a started Operator gets the servers of its Workstream and gives its report to the Go host before its session ends",
      () =>
        Effect.gen(function* () {
          yield* selectServer;
          const dataDir = yield* workDirectory;
          const started = yield* start(startBody(dataDir));
          assert.isFalse(started.refused);
          yield* waitFor(endReason(started.id).pipe(Effect.map((reason) => reason === "done")));
          const server = yield* TestServer;
          assert.deepStrictEqual(
            server.go.operators.map((call) => call.route),
            ["register", "prepare", "deliver"],
          );
          const prepared = yield* operatorCalls("prepare");
          assert.deepStrictEqual(prepared[0]?.body, {
            session: started.id,
            directory: "# Directory of the recurring task\n\n/tmp/recurring\n\n",
            text: "Update the listings.",
          });
          const delivered = yield* operatorCalls("deliver");
          const body = yield* Schema.decodeUnknownEffect(
            Schema.Struct({
              repository: Schema.String,
              workstream: Schema.Int,
              text: Schema.String,
            }),
          )(delivered[0]?.body);
          assert.strictEqual(body.repository, "owner/shop");
          assert.strictEqual(body.workstream, 12);
          assert.include(body.text, `Report of the Operator ${started.id}:\n\n`);
          assert.include(body.text, '"name":"files"');
          assert.include(body.text, '"command":"files-server"');
          assert.include(body.text, '"value":"env-secret"');
        }),
    );
  },
);

layer(agentServer({ MOBIUS_ROLES: roles, MOBIUS_FAKE_PROMPT_HANG: "1" }), {
  excludeTestServices: true,
})("a stop of an Operator", (it) => {
  it.effect("of a Workstream ends its session as stopped and gives no report", () =>
    Effect.gen(function* () {
      const dataDir = yield* workDirectory;
      const first = yield* start(startBody(dataDir));
      const foreign = yield* start(startBody(dataDir, 13));
      yield* waitFor(operatorCalls("prepare").pipe(Effect.map((calls) => calls.length === 2)));
      yield* post("/internal/operators/stop-workstream", {
        repository: "owner/shop",
        workstream: 12,
      });
      yield* waitFor(endReason(first.id).pipe(Effect.map((reason) => reason === "stopped")));
      assert.lengthOf(yield* operatorCalls("deliver"), 0);
      assert.isNull(yield* endReason(foreign.id));
      assert.isFalse(
        yield* message({ repository: "owner/shop", workstream: 12, id: first.id, text: "More." }),
      );
      yield* post("/internal/operators/stop-workstream", {
        repository: "owner/shop",
        workstream: 13,
      });
      yield* waitFor(endReason(foreign.id).pipe(Effect.map((reason) => reason === "stopped")));
    }),
  );

  it.effect("a message goes to the open Operator of its own Workstream only", () =>
    Effect.gen(function* () {
      const started = yield* start(startBody(yield* workDirectory));
      const own = { repository: "owner/shop", workstream: 12, id: started.id, text: "More." };
      assert.isTrue(yield* message(own));
      assert.isFalse(yield* message({ ...own, workstream: 13 }));
      assert.isFalse(yield* message({ ...own, id: started.id + 1000 }));
      yield* post("/internal/operators/stop-workstream", {
        repository: "owner/shop",
        workstream: 12,
      });
      yield* waitFor(endReason(started.id).pipe(Effect.map((reason) => reason === "stopped")));
    }),
  );
});
