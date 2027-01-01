import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Octokit } from "@octokit/core";
import { DateTime, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { GitHub, type Repository } from "../src/GitHub.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { IncomingChanges } from "../src/IncomingChanges.ts";
import { IssueStarts } from "../src/IssueStarts.ts";
import { IssueTriage } from "../src/IssueTriage.ts";
import { Trust } from "../src/Trust.ts";
import { testDatabase } from "./testDatabase.ts";

const calls: Array<string> = [];
const github: { events: ReadonlyArray<unknown>; status: number } = { events: [], status: 200 };

const fakeFetch = async (url: string | URL | Request) => {
  const address = new URL(String(url));
  if (address.pathname === "/repos/owner/shop/issues/5/events") {
    const body = address.searchParams.get("page") === "1" ? github.events : [];
    return new Response(JSON.stringify(github.status === 200 ? body : { message: "Not Found" }), {
      status: github.status,
      headers: { "content-type": "application/json" },
    });
  }
  return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
};

const repository: Repository = {
  fullName: "owner/shop",
  owner: "owner",
  name: "shop",
  defaultBranch: "main",
  cloneUrl: "",
  appId: 1,
  appSlug: "mobius",
  octokit: new Octokit({ request: { fetch: fakeFetch } }),
  token: () => Effect.succeed(""),
  readToken: () => Effect.succeed(""),
};

const database = Layer.unwrap(
  testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
).pipe(Layer.provideMerge(BunServices.layer));

const services = IncomingChanges.layer.pipe(
  Layer.provide([
    Layer.mock(GitHub)({ repository: () => Effect.succeed(repository) }),
    Layer.mock(GoSocket)({
      sendOutgoing: (name, id) =>
        Effect.sync(() => {
          calls.push(`send ${name} ${id}`);
        }),
    }),
    Layer.mock(IssueStarts)({
      requestStart: (name, number, by) =>
        Effect.sync(() => {
          calls.push(`start ${name}#${number} by ${by}`);
          return true;
        }),
    }),
    Layer.mock(IssueTriage)({
      setTriage: (name, number, triage, at) =>
        Effect.sync(() => {
          calls.push(
            `triage ${name}#${number} ${triage} ${Option.match(at, {
              onNone: () => "now",
              onSome: DateTime.formatIso,
            })}`,
          );
          return true;
        }),
    }),
    Trust.layer,
  ]),
  Layer.provideMerge(database),
);

const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM incoming_changes`;
  yield* sql`DELETE FROM outgoing_changes`;
  calls.length = 0;
  github.events = [];
  github.status = 200;
});

const outgoing = (sql: SqlClient.SqlClient) =>
  sql<{ number: number; field: string; status: string }>`
    SELECT number, field, status FROM outgoing_changes ORDER BY id`;

const startChange = (change: string, actor: string, metadata = '{"label":"mobius:ready"}') => ({
  repository: "owner/shop",
  number: 5,
  change,
  actor,
  metadata,
});

describe("IncomingChanges.applyStart", () => {
  it.effect("starts the issue for a trusted person and writes the label back", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;
      const sql = yield* SqlClient.SqlClient;

      const started = yield* changes.applyStart(
        "owner/shop",
        startChange("labeled", "alice"),
        true,
      );

      assert.isTrue(started);
      assert.deepStrictEqual(
        (yield* outgoing(sql)).map((row) => [row.number, row.field]),
        [[5, "start"]],
      );
      assert.strictEqual(calls[0], "start owner/shop#5 by alice");
      assert.match(calls[1] ?? "", /^send owner\/shop \d+$/);
    }).pipe(Effect.provide(services)),
  );

  it.effect("starts nothing for an actor that is not trusted, and writes the label back", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;
      const sql = yield* SqlClient.SqlClient;

      const started = yield* changes.applyStart(
        "owner/shop",
        startChange("labeled", "mallory"),
        false,
      );

      assert.isFalse(started);
      assert.strictEqual((yield* outgoing(sql)).length, 1);
      assert.deepStrictEqual(
        calls.map((call) => call.split(" ")[0]),
        ["send"],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("starts the issue for the App actor of an upgrade change, with no Record", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;

      const started = yield* changes.applyStart(
        "owner/shop",
        startChange("labeled", "mobius[bot]", '{"label":"mobius:ready","upgrade":true}'),
        false,
      );

      assert.isFalse(started);
      assert.strictEqual(calls[0], "start owner/shop#5 by mobius[bot]");
    }).pipe(Effect.provide(services)),
  );

  it.effect("does not start the App actor of a change that is no upgrade", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;

      yield* changes.applyStart("owner/shop", startChange("labeled", "mobius[bot]"), false);

      assert.deepStrictEqual(
        calls.map((call) => call.split(" ")[0]),
        ["send"],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("changes nothing for a removal of the label", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;
      const sql = yield* SqlClient.SqlClient;

      const started = yield* changes.applyStart(
        "owner/shop",
        startChange("unlabeled", "alice"),
        true,
      );

      assert.isFalse(started);
      assert.deepStrictEqual(calls, []);
      assert.deepStrictEqual(yield* outgoing(sql), []);
    }).pipe(Effect.provide(services)),
  );
});

const triageChange = (
  change: string,
  id: number,
  metadata = '{"at":"2026-01-02T03:04:05.000Z","label":"mobius:triage"}',
) => ({ repository: "owner/shop", number: 5, change, actor: "alice", id, metadata });

const appEvent = (id: number, label: string) => ({
  id,
  event: "labeled",
  actor: { login: "Mobius[bot]" },
  label: { name: label },
  created_at: "2026-01-03T00:00:00Z",
});

const addLaterAppChange = (sql: SqlClient.SqlClient) =>
  sql`INSERT INTO incoming_changes (integration, external_id, repository, number, field, change, actor, metadata,
                                    status, created_at)
      VALUES ('github', '20', 'owner/shop', 5, 'triage', 'labeled', 'mobius[bot]', '{}', 'done',
              '2026-01-03T00:00:00Z')`;

describe("IncomingChanges.applyTriage", () => {
  it.effect("writes the state back for an actor that is not trusted", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;
      const sql = yield* SqlClient.SqlClient;

      yield* changes.applyTriage("owner/shop", triageChange("labeled", 10), false);

      assert.deepStrictEqual(
        (yield* outgoing(sql)).map((row) => [row.number, row.field]),
        [[5, "triage"]],
      );
      assert.strictEqual(calls.length, 1);
      assert.match(calls[0] ?? "", /^send owner\/shop \d+$/);
    }).pipe(Effect.provide(services)),
  );

  it.effect("stores the write back under the repository of the change", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;
      const sql = yield* SqlClient.SqlClient;

      yield* changes.applyTriage(
        "owner/shop",
        { ...triageChange("labeled", 10), repository: "Owner/Shop" },
        false,
      );

      assert.deepStrictEqual(
        (yield* outgoing(sql)).map((row) => row.number),
        [5],
      );
      assert.deepStrictEqual(yield* sql`SELECT repository FROM outgoing_changes`, [
        { repository: "Owner/Shop" },
      ]);
      assert.match(calls[0] ?? "", /^send owner\/shop \d+$/);
    }).pipe(Effect.provide(services)),
  );

  it.effect("sets the state at the time of the label event for a trusted actor", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;

      yield* changes.applyTriage("owner/shop", triageChange("labeled", 10), true);

      assert.deepStrictEqual(calls, ["triage owner/shop#5 true 2026-01-02T03:04:05.000Z"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("clears the state for a removal of the label", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;

      yield* changes.applyTriage("owner/shop", triageChange("unlabeled", 10), true);

      assert.deepStrictEqual(calls, ["triage owner/shop#5 false now"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("changes nothing when a later triage change of the App is stored", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;
      const sql = yield* SqlClient.SqlClient;
      yield* addLaterAppChange(sql);

      yield* changes.applyTriage("owner/shop", triageChange("labeled", 10), true);

      assert.deepStrictEqual(calls, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("changes nothing when a triage change waits to be sent", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO outgoing_changes (integration, repository, number, field, status, created_at)
        VALUES ('github', 'owner/shop', 5, 'triage', 'pending', '2026-01-03T00:00:00Z')`;

      yield* changes.applyTriage("owner/shop", triageChange("labeled", 10), true);

      assert.deepStrictEqual(calls, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("changes nothing when GitHub has a later triage event of the App", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;
      github.events = [appEvent(20, "mobius:triage")];

      yield* changes.applyTriage("owner/shop", triageChange("labeled", 10), true);

      assert.deepStrictEqual(calls, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("ignores an older event, another label and another actor on GitHub", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;
      github.events = [
        appEvent(5, "mobius:triage"),
        appEvent(20, "bug"),
        { ...appEvent(21, "mobius:triage"), actor: { login: "alice" } },
      ];

      yield* changes.applyTriage("owner/shop", triageChange("labeled", 10), true);

      assert.strictEqual(calls.length, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("sets the state when GitHub has no such issue", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;
      github.status = 404;

      yield* changes.applyTriage("owner/shop", triageChange("labeled", 10), true);

      assert.strictEqual(calls.length, 1);
    }).pipe(Effect.provide(services)),
  );
});
