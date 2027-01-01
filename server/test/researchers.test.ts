import { assert, layer } from "@effect/vitest";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { Effect, Schedule, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { HttpClientResponse } from "effect/http";
import { StartedResearcher, type StartResearcher } from "../src/api/Researchers.ts";
import { baseRoles, TestServer } from "./testServer.ts";
import { agentServer, post, workDirectory } from "./sessionKit.ts";

const settings = (dataDir: string): typeof StartResearcher.Type.settings => ({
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

const startBody = (dataDir: string, workstream = 12): typeof StartResearcher.Type => ({
  caller: {
    role: "lead",
    organization: "owner",
    workstreamRepository: "owner/shop",
    workstream,
    issue: null,
    parent: 1,
  },
  repository: "owner/shop",
  question: "Where is the price?",
  settings: settings(dataDir),
});

const start = Effect.fn("start")(function* (body: typeof StartResearcher.Type) {
  const response = yield* post("/internal/researchers/start", body);
  return yield* HttpClientResponse.schemaBodyJson(StartedResearcher)(response);
});

const found = Effect.fn("found")(function* (route: string, body: object) {
  const response = yield* post(`/internal/researchers/${route}`, body);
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

const researcherCalls = (route: string) =>
  Effect.gen(function* () {
    const server = yield* TestServer;
    return server.go.researchers.filter((call) => call.route === route);
  });

// A dsh session needs no tools/list of the fake agent.
const roles = JSON.stringify(
  baseRoles.map((role) => ({ ...role, harness: "dsh", model: "sonnet", effort: "high" })),
);

layer(agentServer({ MOBIUS_ROLES: roles }), { excludeTestServices: true })(
  "the Researcher routes of the Bun process",
  (it) => {
    it.effect(
      "a started Researcher gives its report to the Go host before its worktree goes away and its session ends",
      () =>
        Effect.gen(function* () {
          const dataDir = yield* workDirectory;
          const started = yield* start(startBody(dataDir));
          assert.isFalse(started.refused);
          yield* waitFor(endReason(started.id).pipe(Effect.map((reason) => reason === "done")));
          const registered = yield* researcherCalls("register");
          assert.lengthOf(registered, 1);
          const prepared = yield* researcherCalls("prepare");
          assert.deepStrictEqual(
            prepared.map((call) => call.body),
            [
              {
                session: started.id,
                repository: "owner/shop",
                dir: `${dataDir}/worktrees/owner/shop/research-${started.id}`,
                question: "Where is the price?",
              },
            ],
          );
          const server = yield* TestServer;
          const routes = server.go.researchers.map((call) => call.route);
          assert.deepStrictEqual(routes, ["register", "prepare", "deliver", "remove-copy"]);
          const delivered = yield* researcherCalls("deliver");
          const body = yield* Schema.decodeUnknownEffect(
            Schema.Struct({ id: Schema.Int, role: Schema.String, report: Schema.String }),
          )(delivered[0]?.body);
          assert.strictEqual(body.id, started.id);
          assert.strictEqual(body.role, "lead");
          assert.include(body.report, "; permission ");
        }),
    );
  },
);

layer(agentServer({ MOBIUS_ROLES: roles, MOBIUS_FAKE_PROMPT_HANG: "1" }), {
  excludeTestServices: true,
})("a stop of a Researcher", (it) => {
  it.effect("ends its session as stopped, removes its worktree and gives no report", () =>
    Effect.gen(function* () {
      const started = yield* start(startBody(yield* workDirectory));
      yield* waitFor(researcherCalls("prepare").pipe(Effect.map((calls) => calls.length === 1)));
      const foreign = yield* found("stop", {
        workstreamRepository: "owner/shop",
        workstream: 13,
        id: started.id,
      });
      assert.isFalse(foreign);
      const stopped = yield* found("stop", {
        workstreamRepository: "owner/shop",
        workstream: 12,
        id: started.id,
      });
      assert.isTrue(stopped);
      assert.strictEqual(yield* endReason(started.id), "stopped");
      assert.lengthOf(yield* researcherCalls("deliver"), 0);
      assert.lengthOf(yield* researcherCalls("remove-copy"), 1);
      const again = yield* found("stop", {
        workstreamRepository: "owner/shop",
        workstream: 12,
        id: started.id,
      });
      assert.isFalse(again);
    }),
  );

  it.effect("a message goes to the open Researcher of its own Workstream only", () =>
    Effect.gen(function* () {
      const started = yield* start(startBody(yield* workDirectory));
      const own = {
        workstreamRepository: "owner/shop",
        workstream: 12,
        id: started.id,
        text: "More.",
      };
      assert.isTrue(yield* found("message", own));
      assert.isFalse(yield* found("message", { ...own, workstream: 13 }));
      assert.isFalse(yield* found("message", { ...own, id: started.id + 1000 }));
      yield* found("stop", own);
      assert.isFalse(yield* found("message", own));
    }),
  );

  it.effect("of a Workstream stops each of its Researchers", () =>
    Effect.gen(function* () {
      const dataDir = yield* workDirectory;
      const first = yield* start(startBody(dataDir));
      const second = yield* start(startBody(dataDir));
      yield* post("/internal/researchers/stop-workstream", {
        workstreamRepository: "owner/shop",
        workstream: 12,
      });
      yield* waitFor(
        Effect.all([endReason(first.id), endReason(second.id)]).pipe(
          Effect.map((reasons) => reasons.every((reason) => reason === "stopped")),
        ),
      );
    }),
  );
});
