import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Octokit } from "@octokit/core";
import { ConfigProvider, DateTime, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { GitHub, type Repository } from "../src/GitHub.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { OutgoingChanges } from "../src/OutgoingChanges.ts";
import { IncomingChanges } from "../src/IncomingChanges.ts";
import { IncomingTreeChanges } from "../src/IncomingTreeChanges.ts";
import { IssueStarts } from "../src/IssueStarts.ts";
import { IssueTriage } from "../src/IssueTriage.ts";
import { Trust } from "../src/Trust.ts";
import { WorkstreamClose } from "../src/WorkstreamClose.ts";
import { Workstreams } from "../src/Workstreams.ts";
import { testDatabase } from "./testDatabase.ts";

const calls: Array<string> = [];
const github: { events: ReadonlyArray<unknown>; status: number; stateReason: string | null } = {
  events: [],
  status: 200,
  stateReason: null,
};
let inTree = false;

const fakeFetch = async (url: string | URL | Request) => {
  const address = new URL(String(url));
  if (address.pathname === "/repos/owner/shop/issues/5/events") {
    const body = address.searchParams.get("page") === "1" ? github.events : [];
    return new Response(JSON.stringify(github.status === 200 ? body : { message: "Not Found" }), {
      status: github.status,
      headers: { "content-type": "application/json" },
    });
  }
  if (address.pathname === "/repos/owner/shop/issues/5") {
    return new Response(
      JSON.stringify({ number: 5, state: "closed", state_reason: github.stateReason }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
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
    Layer.mock(IncomingTreeChanges)({
      applyTreeIssue: () => Effect.succeed({ inTree }),
      applyParent: (name, change, trusted) =>
        Effect.sync(() => {
          calls.push(`parent ${name} ${change.number} ${trusted}`);
          return { added: true };
        }),
    }),
    Layer.mock(OutgoingChanges)({
      sendNow: (name, id) =>
        Effect.sync(() => {
          calls.push(`send ${name} ${id}`);
        }),
    }),
    Layer.mock(GoSocket)({
      applyLevel: (_name, number, level) =>
        Effect.sync(() => {
          calls.push(`apply-level|${number}|${level}|`);
        }),
      applyStateLabels: (name, change) =>
        Effect.sync(() => {
          calls.push(`labels ${name} ${change.number}`);
        }),
      addStartedRecord: (name, change) =>
        Effect.sync(() => {
          calls.push(`record ${name} ${change.actor}`);
        }),
    }),
    Layer.mock(WorkstreamClose)({
      close: (_name, number, reason) =>
        Effect.sync(() => {
          calls.push(`close|${number}||${reason}`);
        }),
    }),
    Layer.mock(Workstreams)({
      add: (_name, number, actor) =>
        Effect.sync(() => {
          calls.push(`add|${number}|${actor}`);
        }),
      reopen: (_name, number, actor) =>
        Effect.sync(() => {
          calls.push(`reopen|${number}|${actor}`);
        }),
      remove: (_name, number) =>
        Effect.sync(() => {
          calls.push(`remove|${number}`);
        }),
      setTitle: (name, number, title) =>
        Effect.sync(() => {
          calls.push(`title ${name} ${number} ${title}`);
        }),
      changeBrief: (name, number, actor, brief) =>
        Effect.sync(() => {
          calls.push(`brief ${name} ${number} ${actor} ${brief}`);
        }),
      changeLevel: (name, number, title, level, actor) =>
        Effect.sync(() => {
          calls.push(`level ${name} ${number} ${title} ${level} ${actor}`);
        }),
      setEvergreen: (name, number, on) =>
        Effect.sync(() => {
          calls.push(`evergreen ${name} ${number} ${on}`);
        }),
      setMaintenance: (name, number, on) =>
        Effect.sync(() => {
          calls.push(`maintenance ${name} ${number} ${on}`);
        }),
      setSkills: (name, number, on) =>
        Effect.sync(() => {
          calls.push(`skills ${name} ${number} ${on}`);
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
    Trust.layer.pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            MOBIUS_TRUSTED_USERS: '["alice"]',
            MOBIUS_TRUSTED_BOTS: "[]",
          }),
        ),
      ),
    ),
  ]),
  Layer.provideMerge(database),
);

const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM incoming_changes`;
  yield* sql`DELETE FROM outgoing_changes`;
  yield* sql`DELETE FROM workstreams`;
  calls.length = 0;
  inTree = false;
  github.stateReason = null;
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

const fieldChange = (field: string, change: string, actor: string, metadata = "{}") => ({
  repository: "owner/shop",
  number: 5,
  field,
  change,
  actor,
  metadata,
});

const addWorkstream = (sql: SqlClient.SqlClient, flags = "") =>
  sql.unsafe(
    `INSERT INTO workstreams (repository, number, state, title${flags === "" ? "" : ", " + flags.split("=")[0]}) VALUES ('owner/shop', 5, 'open', 'Shop'${flags === "" ? "" : ", " + flags.split("=")[1]})`,
  );

describe("IncomingChanges.applyWorkstream", () => {
  it.effect("adds a Workstream for the label of a trusted user, and writes back for another", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;
      const sql = yield* SqlClient.SqlClient;

      yield* changes.applyWorkstream(
        "owner/shop",
        fieldChange("workstream", "labeled", "alice"),
        true,
      );
      yield* changes.applyWorkstream(
        "owner/shop",
        fieldChange("workstream", "labeled", "mallory"),
        false,
      );

      assert.deepStrictEqual(calls.slice(0, 1), ["add|5|alice"]);
      assert.deepStrictEqual(
        (yield* outgoing(sql)).map((row) => [row.number, row.field]),
        [[5, "workstream"]],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("removes the Workstream for an unlabel, and ignores a label of a known row", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;
      const sql = yield* SqlClient.SqlClient;
      yield* addWorkstream(sql);

      yield* changes.applyWorkstream(
        "owner/shop",
        fieldChange("workstream", "labeled", "alice"),
        true,
      );
      yield* changes.applyWorkstream(
        "owner/shop",
        fieldChange("workstream", "unlabeled", "alice"),
        true,
      );

      assert.deepStrictEqual(calls, ["remove|5"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("closes with the reason of the issue for the App, and reopens", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;
      github.stateReason = "not_planned";

      yield* changes.applyWorkstream(
        "owner/shop",
        fieldChange("state", "closed", "mobius[bot]"),
        false,
      );
      yield* changes.applyWorkstream("owner/shop", fieldChange("state", "reopened", "alice"), true);

      assert.deepStrictEqual(calls, ["close|5||not planned", "reopen|5|alice"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("sets the title and the brief of a trusted user, and writes back for another", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;
      const sql = yield* SqlClient.SqlClient;
      yield* addWorkstream(sql);

      yield* changes.applyWorkstream(
        "owner/shop",
        fieldChange("title", "renamed", "alice", '{"title":"New"}'),
        true,
      );
      yield* changes.applyWorkstream(
        "owner/shop",
        fieldChange("body", "edited", "alice", '{"body":"Text"}'),
        true,
      );
      yield* changes.applyWorkstream(
        "owner/shop",
        fieldChange("title", "renamed", "mallory", '{"title":"Bad"}'),
        false,
      );

      assert.deepStrictEqual(calls.slice(0, 2), [
        "title owner/shop 5 New",
        "brief owner/shop 5 alice Text",
      ]);
      assert.deepStrictEqual(
        (yield* outgoing(sql)).map((row) => row.field),
        ["title"],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("reopens an issue with no row only when the actor may change it", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;

      yield* changes.applyReopen("owner/shop", fieldChange("state", "reopened", "mallory"), false);
      yield* changes.applyReopen(
        "owner/shop",
        fieldChange("state", "reopened", "mobius[bot]"),
        false,
      );

      assert.deepStrictEqual(calls, ["reopen|5|mobius[bot]"]);
    }).pipe(Effect.provide(services)),
  );
});

describe("IncomingChanges.applySetting", () => {
  it.effect("changes the level from the stored settings", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;
      const sql = yield* SqlClient.SqlClient;
      yield* addWorkstream(sql, "auto_merge=1");

      yield* changes.applySetting("owner/shop", fieldChange("autopilot", "labeled", "alice"), true);

      assert.deepStrictEqual(calls, [
        "level owner/shop 5 Shop start_and_merge @alice",
        "apply-level|5|start_and_merge|",
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("sets a setting, and writes the evergreen label back for a managed Workstream", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;
      const sql = yield* SqlClient.SqlClient;
      yield* addWorkstream(sql);

      yield* changes.applySetting("owner/shop", fieldChange("skills", "labeled", "alice"), true);
      yield* changes.applySetting(
        "owner/shop",
        fieldChange("maintenance", "unlabeled", "alice"),
        true,
      );
      yield* sql`UPDATE workstreams SET skills = 1`;
      yield* changes.applySetting("owner/shop", fieldChange("evergreen", "labeled", "alice"), true);

      assert.deepStrictEqual(calls.slice(0, 2), [
        "skills owner/shop 5 true",
        "maintenance owner/shop 5 false",
      ]);
      assert.deepStrictEqual(
        (yield* outgoing(sql)).map((row) => row.field),
        ["evergreen"],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("writes back for an actor that is not trusted", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;
      const sql = yield* SqlClient.SqlClient;
      yield* addWorkstream(sql);

      yield* changes.applySetting(
        "owner/shop",
        fieldChange("autopilot", "labeled", "mallory"),
        false,
      );

      assert.deepStrictEqual(
        (yield* outgoing(sql)).map((row) => row.field),
        ["autopilot"],
      );
      assert.strictEqual(calls.length, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("changes nothing for a Workstream with no copy", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;
      const sql = yield* SqlClient.SqlClient;
      inTree = true;

      yield* changes.applySetting("owner/shop", fieldChange("evergreen", "labeled", "alice"), true);
      yield* changes.applySetting("owner/shop", fieldChange("skills", "labeled", "alice"), true);

      assert.strictEqual(calls.length, 0);
      assert.strictEqual((yield* outgoing(sql)).length, 0);
    }).pipe(Effect.provide(services)),
  );
});

const addPending = (
  sql: SqlClient.SqlClient,
  id: string,
  field: string,
  change: string,
  actor: string,
  metadata = "{}",
) => sql`
  INSERT INTO incoming_changes (integration, external_id, repository, number, field, change, actor, metadata, status, created_at)
  VALUES ('github', ${id}, 'owner/shop', 5, ${field}, ${change}, ${actor}, ${metadata}, 'pending', '2027-01-01T00:00:00Z')`;

describe("IncomingChanges.applyPending", () => {
  it.effect(
    "applies each pending change in order, marks it done, and gives the entered issues",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const changes = yield* IncomingChanges;
        const sql = yield* SqlClient.SqlClient;
        yield* addPending(
          sql,
          "1",
          "state_labels",
          "unlabeled",
          "alice",
          '{"label":"mobius:working"}',
        );
        yield* addPending(sql, "2", "parent", "added", "alice");
        yield* addPending(sql, "3", "start", "labeled", "alice", '{"label":"mobius:ready"}');
        yield* addPending(sql, "4", "autopilot", "labeled", "mallory");
        yield* addPending(sql, "5", "title", "renamed", "alice");

        const entered = yield* changes.applyPending("owner/shop", "owner/shop");

        assert.deepStrictEqual(entered, [{ repository: "owner/shop", number: 5 }]);
        assert.deepStrictEqual(calls.slice(0, 3), [
          "labels owner/shop 5",
          "parent owner/shop 5 true",
          "start owner/shop#5 by alice",
        ]);
        assert.strictEqual(calls[4], "record owner/shop alice");
        const pending = yield* sql<{ status: string }>`SELECT status FROM incoming_changes`;
        assert.isTrue(pending.every((row) => row.status === "done"));
      }).pipe(Effect.provide(services)),
  );

  it.effect("gives an unstored issue that is in no tree a reopen", () =>
    Effect.gen(function* () {
      yield* reset;
      const changes = yield* IncomingChanges;
      const sql = yield* SqlClient.SqlClient;
      yield* addPending(sql, "1", "state", "reopened", "alice");

      yield* changes.applyPending("owner/shop", "owner/shop");

      assert.strictEqual(calls[0], "reopen|5|alice");
    }).pipe(Effect.provide(services)),
  );
});
