import { assert, layer } from "@effect/vitest";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { Effect, Fiber, Schedule, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { HttpClientResponse } from "effect/http";
import {
  AddedSession,
  OpenedSession,
  SlotWaited,
  type AddSession,
  type OpenSession,
  type WaitSlot,
} from "../src/api/SessionOpen.ts";
import { TestServer } from "./testServer.ts";
import { agentServer, Failure, post, workDirectory } from "./sessionKit.ts";

const spec = (overrides: Partial<typeof AddSession.Type.spec> = {}) => ({
  role: "implementer",
  organization: "owner",
  repository: "owner/shop",
  workstreamRepository: "owner/shop",
  workstream: 12,
  issue: null,
  parent: null,
  task: 0,
  dir: "",
  ...overrides,
});

const binding = (harness: typeof AddSession.Type.binding.harness = "claude-code") => ({
  harness,
  model: harness === "dsh" ? "sonnet" : "opus",
  effort: harness === "dsh" ? "high" : "low",
  context: 0,
});

const addBody = (overrides: Partial<typeof AddSession.Type> = {}): typeof AddSession.Type => ({
  spec: spec(),
  binding: binding(),
  worker: true,
  tracked: false,
  ...overrides,
});

const waitBody = (
  row: Partial<typeof WaitSlot.Type> = {},
  specOverrides: Partial<typeof AddSession.Type.spec> = {},
): typeof WaitSlot.Type => ({
  spec: spec(specOverrides),
  binding: binding(),
  worker: false,
  since: "1",
  ...row,
});

const openBody = (
  dir: string,
  harness: typeof AddSession.Type.binding.harness,
  overrides: Partial<typeof OpenSession.Type> = {},
): typeof OpenSession.Type => ({
  spec: spec({ dir }),
  binding: binding(harness),
  shortCache: false,
  chrome: false,
  startReason: "starts the agent",
  agentsAddr: "127.0.0.1:1",
  dataDir: dir,
  toolsTimeout: 200,
  startTimeout: 30_000,
  maxRestarts: 0,
  ...overrides,
});

const add = Effect.fn("add")(function* (body: typeof AddSession.Type) {
  const response = yield* post("/internal/sessions/add", body);
  return yield* HttpClientResponse.schemaBodyJson(AddedSession)(response);
});

const waitSlot = Effect.fn("waitSlot")(function* (row: number, body: typeof WaitSlot.Type) {
  const response = yield* post(`/internal/sessions/${row}/wait-slot`, body);
  return yield* HttpClientResponse.schemaBodyJson(SlotWaited)(response);
});

const query = <A, I>(schema: Schema.Codec<A, I>, text: string) =>
  Effect.gen(function* () {
    const server = yield* TestServer;
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql
        .unsafe(text)
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(schema))));
    }).pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));
  });

const Count = Schema.Struct({ n: Schema.Int });

const noAccessInputs = (noAccess: { kind: string; reason: string } | null) => ({
  ci: false,
  followsRole: false,
  drain: { kind: "drain", reason: "Mobius restarts for an upgrade." },
  draining: null,
  startOff: null,
  paused: null,
  noAccess,
  queue: [],
  maxes: { lead: 5 },
  slots: null,
});

const calls = (route: string) =>
  Effect.gen(function* () {
    const server = yield* TestServer;
    return server.go.sessionCalls.filter((call) => call.route === route);
  });

const waitFor = Effect.fn("waitFor")(function* <E, R>(condition: Effect.Effect<boolean, E, R>) {
  return yield* condition.pipe(
    Effect.repeat({ schedule: Schedule.spaced("50 millis"), while: (done) => !done }),
    Effect.timeout("10 seconds"),
  );
});

layer(agentServer(), { excludeTestServices: true })("the open routes of the Bun process", (it) => {
  it.effect(
    "add writes the row and tells the clients, and counts a session that is no Worker",
    () =>
      Effect.gen(function* () {
        const server = yield* TestServer;
        const before = (yield* calls("node")).length;
        const worker = yield* add(addBody());
        const chat = yield* add(addBody({ spec: spec({ role: "lead" }), worker: false }));
        assert.isFalse(worker.refused);
        assert.isFalse(chat.refused);
        const rows = yield* query(
          Schema.Struct({
            role: Schema.String,
            model: Schema.String,
            effort: Schema.NullOr(Schema.String),
          }),
          `SELECT role, model, effort FROM sessions WHERE id IN (${worker.session}, ${chat.session}) ORDER BY id`,
        );
        assert.deepStrictEqual(rows, [
          { role: "implementer", model: "opus", effort: "low" },
          { role: "lead", model: "opus", effort: "low" },
        ]);
        const counted = yield* query(
          Count,
          "SELECT COUNT(*) AS n FROM drain_sessions WHERE role = 'lead'",
        );
        assert.deepStrictEqual(counted, [{ n: 1 }]);
        const nodes = yield* calls("node");
        assert.deepStrictEqual(
          nodes.slice(before).map((call) => call.session),
          [String(worker.session), String(chat.session)],
        );
        assert.isDefined(server);
      }),
  );

  it.effect("add refuses a session that is no Worker after seal", () =>
    Effect.gen(function* () {
      yield* query(Schema.Struct({}), "UPDATE drain_state SET sealed = 1");
      const refused = yield* add(addBody({ spec: spec({ role: "judge" }), worker: false }));
      yield* query(Schema.Struct({}), "UPDATE drain_state SET sealed = 0");
      assert.isTrue(refused.refused);
      const rows = yield* query(Count, "SELECT COUNT(*) AS n FROM sessions WHERE role = 'judge'");
      assert.deepStrictEqual(rows, [{ n: 0 }]);
    }),
  );

  it.effect("waitSlot gives the slot, starts the row and adds the queue step", () =>
    Effect.gen(function* () {
      const added = yield* add(addBody({ spec: spec({ role: "reviewer" }) }));
      const queued = yield* query(
        Schema.Struct({ startedAt: Schema.String }),
        `SELECT started_at AS startedAt FROM sessions WHERE id = ${added.session}`,
      );
      const waited = yield* waitSlot(
        added.session,
        waitBody({ worker: false }, { role: "reviewer" }),
      );
      assert.isFalse(waited.left);
      const taken = yield* calls("slot-taken");
      const own = taken.filter((call) => call.session === String(added.session));
      assert.lengthOf(own, 1);
      const rows = yield* query(
        Schema.Struct({ startedAt: Schema.String, queueWait: Schema.NullOr(Schema.String) }),
        `SELECT started_at AS startedAt, queue_wait AS queueWait FROM sessions WHERE id = ${added.session}`,
      );
      assert.isNull(rows[0]?.queueWait);
      const steps = yield* query(
        Schema.Struct({ kind: Schema.String, startedAt: Schema.String, harness: Schema.String }),
        `SELECT kind, started_at AS startedAt, harness FROM step_times WHERE session = ${added.session}`,
      );
      assert.deepStrictEqual(steps, [
        { kind: "queue", startedAt: queued[0]?.startedAt, harness: "claude-code" },
      ]);
    }),
  );

  it.effect("waitSlot tells that a task left the queue", () =>
    Effect.gen(function* () {
      const added = yield* add(addBody({ spec: spec({ task: 5 }) }));
      const waited = yield* waitSlot(added.session, waitBody({}, { task: 5 }));
      assert.isTrue(waited.left);
    }),
  );

  it.effect("waitSlot shows the wait of the Start switch until the switch is on", () =>
    Effect.gen(function* () {
      const server = yield* TestServer;
      const held = {
        kind: "start_off",
        reason: "The Start switch is off.",
      };
      server.fakeGo.setSessionAnswer("slot-inputs", {
        ci: false,
        followsRole: false,
        drain: { kind: "drain", reason: "Mobius restarts for an upgrade." },
        draining: null,
        startOff: held,
        paused: null,
        noAccess: null,
        queue: [{ id: 6, queuedAt: "1", ci: false }],
        maxes: { implementer: 5 },
        slots: null,
      });
      const added = yield* add(addBody({ spec: spec({ task: 6 }) }));
      const fiber = yield* waitSlot(added.session, waitBody({}, { task: 6 })).pipe(
        Effect.forkChild,
      );
      yield* waitFor(
        calls("slot-wait").pipe(
          Effect.map((list) => list.some((call) => call.session === String(added.session))),
        ),
      );
      const shown = (yield* calls("slot-wait")).filter(
        (call) => call.session === String(added.session),
      );
      assert.deepStrictEqual(
        shown.map((call) => call.body),
        [{ wait: held, pauses: false }],
      );
      server.fakeGo.setSessionAnswer("slot-inputs", {
        ci: false,
        followsRole: false,
        drain: { kind: "drain", reason: "Mobius restarts for an upgrade." },
        draining: null,
        startOff: null,
        paused: null,
        noAccess: null,
        queue: [{ id: 6, queuedAt: "1", ci: false }],
        maxes: { implementer: 5 },
        slots: null,
      });
      yield* post("/internal/slots/wake", {});
      const waited = yield* Fiber.join(fiber);
      assert.isFalse(waited.left);
    }),
  );

  it.effect("waitSlot stops the count of a session that has no access and counts it again", () =>
    Effect.gen(function* () {
      const server = yield* TestServer;
      server.fakeGo.setSessionAnswer(
        "slot-inputs",
        noAccessInputs({ kind: "no_access", reason: "The Harness has no access." }),
      );
      yield* query(Schema.Struct({}), "DELETE FROM drain_sessions");
      const added = yield* add(addBody({ spec: spec({ role: "lead" }), worker: false }));
      const uncounted = query(
        Count,
        "SELECT COUNT(*) AS n FROM drain_sessions WHERE role = 'lead' AND uncounted = 1",
      );
      const fiber = yield* waitSlot(
        added.session,
        waitBody({ worker: false }, { role: "lead" }),
      ).pipe(Effect.forkChild);
      yield* waitFor(uncounted.pipe(Effect.map((rows) => rows[0]?.n === 1)));
      server.fakeGo.setSessionAnswer("slot-inputs", noAccessInputs(null));
      yield* post("/internal/slots/wake", {});
      yield* Fiber.join(fiber);
      assert.deepStrictEqual(yield* uncounted, [{ n: 0 }]);
    }),
  );

  it.effect(
    "the count route changes the count of a session and lists it while it is uncounted",
    () =>
      Effect.gen(function* () {
        const added = yield* add(addBody({ spec: spec({ role: "lead" }), worker: false }));
        const mode = (value: string) =>
          post(`/internal/sessions/${added.session}/count`, { mode: value }).pipe(
            Effect.flatMap(
              HttpClientResponse.schemaBodyJson(Schema.Struct({ counted: Schema.Boolean })),
            ),
          );
        const listed = post("/internal/sessions/uncounted", {}).pipe(
          Effect.flatMap(
            HttpClientResponse.schemaBodyJson(
              Schema.Struct({ sessions: Schema.Array(Schema.Int) }),
            ),
          ),
        );
        assert.deepStrictEqual(yield* mode("uncount"), { counted: true });
        assert.include((yield* listed).sessions, added.session);
        assert.deepStrictEqual(yield* mode("count"), { counted: true });
        assert.notInclude((yield* listed).sessions, added.session);
      }),
  );

  it.effect("open starts the agent, configures it and keeps the id of the agent in the row", () =>
    Effect.gen(function* () {
      const dir = yield* workDirectory;
      const response = yield* post("/internal/sessions/1/open", openBody(dir, "dsh"));
      assert.strictEqual(response.status, 200);
      const opened = yield* HttpClientResponse.schemaBodyJson(OpenedSession)(response);
      const rows = yield* query(
        Schema.Struct({ acp: Schema.NullOr(Schema.String) }),
        "SELECT acp_session_id AS acp FROM sessions WHERE id = 1",
      );
      assert.deepStrictEqual(rows, [{ acp: opened.id }]);
      const sent = (yield* calls("slot-wait")).filter((call) => call.session === "1");
      assert.deepStrictEqual(
        sent.map((call) => call.body),
        [
          { wait: { kind: "harness_start", reason: "starts the agent" }, pauses: false },
          { wait: null, pauses: false },
        ],
      );
      assert.lengthOf(
        (yield* calls("copy-skills")).filter((call) => call.session === "1"),
        1,
      );
      yield* (yield* TestServer).client.del(`/internal/sessions/${opened.id}`);
    }),
  );

  it.effect("open fails after the tools timeout for a Claude Code session with no tools/list", () =>
    Effect.gen(function* () {
      const dir = yield* workDirectory;
      const response = yield* post("/internal/sessions/7/open", openBody(dir, "claude-code"));
      assert.strictEqual(response.status, 502);
      const failed = yield* HttpClientResponse.schemaBodyJson(Failure)(response);
      assert.strictEqual(failed.error, "the session sent no tools/list, so it has no Mobius tools");
      const rows = yield* query(
        Schema.Struct({ kind: Schema.String }),
        "SELECT kind FROM transcript WHERE session = 7",
      );
      assert.deepStrictEqual(rows, []);
    }),
  );

  it.effect("open starts the Harness again before it fails, and adds an error row each time", () =>
    Effect.gen(function* () {
      const dir = yield* workDirectory;
      const response = yield* post(
        "/internal/sessions/7/open",
        openBody(dir, "claude-code", { maxRestarts: 1 }),
      );
      assert.strictEqual(response.status, 502);
      const rows = yield* query(
        Schema.Struct({ kind: Schema.String }),
        "SELECT kind FROM transcript WHERE session = 7",
      );
      assert.deepStrictEqual(rows, [{ kind: "error" }]);
    }),
  );

  it.effect("open fails with the refusal of the Harness for a model it does not list", () =>
    Effect.gen(function* () {
      const dir = yield* workDirectory;
      const response = yield* post(
        "/internal/sessions/7/open",
        openBody(dir, "dsh", { binding: { ...binding("dsh"), model: "deepseek-v4-pro" } }),
      );
      assert.strictEqual(response.status, 502);
      const failed = yield* HttpClientResponse.schemaBodyJson(Failure)(response);
      assert.strictEqual(
        failed.error,
        'dsh refuses model "deepseek-v4-pro", it has: default, sonnet',
      );
    }),
  );
});
