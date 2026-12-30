import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { HttpClientRequest, HttpClientResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { Switches } from "../src/api/Switches.ts";
import { makeTestServer, TestServer } from "./testServer.ts";

const Data = Schema.Struct({ data: Switches });
const RecordBody = Schema.Struct({ record: Schema.String });
const Off = Schema.Struct({
  start: Schema.Boolean,
  merge: Schema.Boolean,
  repairs: Schema.Boolean,
});
const Repair = Schema.Struct({ repair: Schema.Boolean });
const PausedAt = Schema.Array(Schema.Struct({ pausedAt: Schema.String }));

const Seeded = Layer.effect(
  TestServer,
  Effect.gen(function* () {
    const server = yield* makeTestServer({});
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO workstreams (id, repository, number, state, title)
        VALUES (1, 'owner/shop', 12, 'open', 'Integrate loyalty plans')`;
      yield* sql`INSERT INTO issues (id, repository, number, title, body, state, author, workstream)
        VALUES (1, 'owner/shop', 41, 'Add plan model', '', 'open', 'owner', 1),
               (2, 'owner/shop', 50, 'Fix the footer', '', 'open', 'owner', 1)`;
    }).pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));
    return server;
  }),
).pipe(Layer.provide(BunServices.layer));

const inDatabase = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    const server = yield* TestServer;
    return yield* effect.pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));
  });

const send = (method: "GET" | "PUT" | "POST", path: string, body?: Schema.Json) =>
  Effect.gen(function* () {
    const server = yield* TestServer;
    const request = HttpClientRequest.make(method)(path);
    return yield* server.client.execute(
      body === undefined ? request : HttpClientRequest.bodyJsonUnsafe(request, body),
    );
  });

const state = Effect.gen(function* () {
  const response = yield* send("GET", "/api/switches");
  assert.strictEqual(response.status, 200);
  return (yield* HttpClientResponse.schemaBodyJson(Data)(response)).data;
});

const turn = (kind: string, on: boolean) => send("PUT", `/api/switches/${kind}`, { on });

const allOn = Effect.gen(function* () {
  for (const kind of ["start", "merge", "repairs"]) {
    yield* turn(kind, true);
  }
});

const hold = (kind: string, issue: number) =>
  send("POST", "/internal/switches/hold", { kind, repository: "owner/shop", issue });

const switchPublishes = Effect.gen(function* () {
  const server = yield* TestServer;
  return server.go.publishes.filter((publish) => publish.switches === true).length;
});

const askRepair = (issue: number) =>
  send("POST", "/internal/switches/repair-issue", { repository: "owner/shop", issue }).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Repair)),
  );

// The layer waits for a real process, so it runs with the real clock.
layer(Seeded, { excludeTestServices: true })("the switch routes of the Bun process", (it) => {
  it.effect("show each switch on with empty tables", () =>
    Effect.gen(function* () {
      yield* allOn;

      assert.deepStrictEqual(yield* state, { start: true, merge: true, repairs: true, held: [] });
    }),
  );

  it.effect("keep the first time of an off switch, and delete it at the on", () =>
    Effect.gen(function* () {
      const server = yield* TestServer;
      for (const kind of ["start", "merge", "repairs"]) {
        yield* allOn;
        const wakes = server.go.pollWakes.count;
        const first = yield* turn(kind, false);

        assert.strictEqual(first.status, 200);
        assert.deepStrictEqual(yield* HttpClientResponse.schemaBodyJson(RecordBody)(first), {
          record: `You turned ${kind[0]?.toUpperCase()}${kind.slice(1)} off.`,
        });
        assert.deepStrictEqual(server.go.records.at(-1), {
          text: `You turned ${kind[0]?.toUpperCase()}${kind.slice(1)} off.`,
          chats: [],
          links: [],
          allOrganizations: true,
        });
        const rows = (name: string) =>
          inDatabase(
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              return yield* sql`SELECT paused_at AS pausedAt FROM global_pauses WHERE kind = ${name}`.pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(PausedAt)),
              );
            }),
          );
        const before = yield* rows(kind);
        const current = yield* state;
        assert.strictEqual(before.length, 1);
        assert.deepStrictEqual(
          [current.start, current.merge, current.repairs],
          [kind !== "start", kind !== "merge", kind !== "repairs"],
        );
        assert.strictEqual(server.go.pollWakes.count, wakes);

        yield* turn(kind, false);
        assert.deepStrictEqual(yield* rows(kind), before);

        yield* turn(kind, true);
        assert.deepStrictEqual(yield* rows(kind), []);
        assert.deepStrictEqual(yield* state, {
          start: true,
          merge: true,
          repairs: true,
          held: [],
        });
        assert.strictEqual(server.go.pollWakes.count, wakes + 1);
      }
    }),
  );

  it.effect("refuse a switch with an unknown kind with 400", () =>
    Effect.gen(function* () {
      const response = yield* turn("deploy", false);

      assert.strictEqual(response.status, 400);
    }),
  );

  it.effect("send one event Switches with each set", () =>
    Effect.gen(function* () {
      yield* allOn;
      const before = yield* switchPublishes;

      yield* turn("merge", false);

      assert.strictEqual(yield* switchPublishes, before + 1);
    }),
  );

  it.effect("list the held work with its Workstream and send one event for a new hold", () =>
    Effect.gen(function* () {
      yield* allOn;
      yield* turn("start", false);
      const before = yield* switchPublishes;

      yield* hold("start", 41);
      assert.strictEqual(yield* switchPublishes, before + 1);
      const first = yield* state;
      assert.strictEqual(first.held.length, 1);
      const [held] = first.held;
      assert.deepStrictEqual(
        { ...held, heldAt: "" },
        {
          kind: "start",
          repository: "owner/shop",
          issue: 41,
          title: "Add plan model",
          workstreamRepository: "owner/shop",
          workstream: 12,
          workstreamTitle: "Integrate loyalty plans",
          heldAt: "",
        },
      );
      assert.notStrictEqual(held?.heldAt, "");

      yield* hold("start", 41);
      yield* hold("start", 50);
      assert.strictEqual(yield* switchPublishes, before + 2);
      const second = yield* state;
      assert.deepStrictEqual(
        second.held.map((work) => work.issue),
        [41, 50],
      );
      assert.deepStrictEqual(second.held[0], held);

      yield* turn("start", true);
      assert.deepStrictEqual((yield* state).held, []);
    }),
  );

  it.effect("add no row and send no event for the hold of a switch that is on", () =>
    Effect.gen(function* () {
      yield* allOn;
      const before = yield* switchPublishes;

      const response = yield* hold("start", 41);

      assert.strictEqual(response.status, 200);
      assert.strictEqual(yield* switchPublishes, before);
      yield* turn("start", false);
      assert.deepStrictEqual((yield* state).held, []);
      yield* turn("start", true);
    }),
  );

  it.effect("do not list the held work of a closed issue", () =>
    Effect.gen(function* () {
      yield* allOn;
      yield* turn("start", false);
      yield* hold("start", 41);
      yield* hold("start", 50);

      yield* inDatabase(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE issues SET state = 'closed' WHERE number = 41`;
        }),
      );

      assert.deepStrictEqual(
        (yield* state).held.map((work) => work.issue),
        [50],
      );
      yield* inDatabase(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE issues SET state = 'open' WHERE number = 41`;
        }),
      );
      yield* turn("start", true);
    }),
  );

  it.effect("give the off state of each switch to Go", () =>
    Effect.gen(function* () {
      yield* allOn;
      yield* turn("repairs", false);

      const response = yield* send("POST", "/internal/switches/off", {});

      assert.deepStrictEqual(yield* HttpClientResponse.schemaBodyJson(Off)(response), {
        start: false,
        merge: false,
        repairs: true,
      });
      yield* turn("repairs", true);
    }),
  );

  it.effect("tell a repair issue from the issue of another task", () =>
    Effect.gen(function* () {
      yield* inDatabase(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO ci_failures (repository, reason, issue, created_at)
            VALUES ('owner/shop', 'flaky', 50, '2026-10-04T10:00:00Z')`;
        }),
      );
      assert.deepStrictEqual(yield* askRepair(50), { repair: true });
      assert.deepStrictEqual(yield* askRepair(41), { repair: false });
    }),
  );
});
