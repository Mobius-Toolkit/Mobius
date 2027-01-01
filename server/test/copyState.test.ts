import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { CopyState } from "../src/CopyState.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";
const publishes = Ref.makeUnsafe(0);

const database = Layer.unwrap(
  testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
).pipe(Layer.provideMerge(BunServices.layer));

const services = CopyState.layer.pipe(
  Layer.provide(
    Layer.mock(GoSocket)({ publishWorkstreams: Ref.update(publishes, (count) => count + 1) }),
  ),
  Layer.provideMerge(database),
);

const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe("DELETE FROM label_changes");
  yield* sql.unsafe("DELETE FROM blockers");
  yield* sql.unsafe("DELETE FROM outgoing_changes");
  yield* sql.unsafe("DELETE FROM issues");
  yield* sql.unsafe("DELETE FROM workstreams");
  yield* sql.unsafe("DELETE FROM sync_cursors");
  yield* sql.unsafe("DELETE FROM copied_repositories");
  yield* Ref.set(publishes, 0);
});

const addIssue = (sql: SqlClient.SqlClient, number: number, labels: ReadonlyArray<string>) =>
  sql`INSERT INTO issues (repository, number, title, body, state, author, kind, metadata)
      VALUES (${shop}, ${number}, 'Title', '', 'open', 'owner', 'task',
              json_object('github', json_object('id', ${number}, 'labels', json(${JSON.stringify(labels)}))))`;

const labelsOf = (sql: SqlClient.SqlClient, number: number) =>
  sql<{ labels: string }>`
    SELECT json_extract(metadata, '$.github.labels') AS labels FROM issues
    WHERE repository = ${shop} AND number = ${number}`.pipe(
    Effect.map((rows) => JSON.parse(rows[0]?.labels ?? "null")),
  );

const countsOf = (sql: SqlClient.SqlClient) =>
  sql<{ repository: string; number: number; count: number }>`
    SELECT repository, number, count FROM label_changes ORDER BY number`;

describe("changeCopiedLabels", () => {
  it.effect("adds and removes labels, sorts them and publishes the change", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addIssue(sql, 7, ["mobius:ready", "bug"]);

      yield* (yield* CopyState).changeCopiedLabels(
        shop,
        7,
        ["mobius:triage", "bug"],
        ["mobius:ready"],
      );

      assert.deepStrictEqual(yield* labelsOf(sql, 7), ["bug", "mobius:triage"]);
      assert.strictEqual(yield* Ref.get(publishes), 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("counts each change of a repository, with a lower case key", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addIssue(sql, 7, []);
      yield* addIssue(sql, 8, []);
      const copyState = yield* CopyState;

      yield* copyState.changeCopiedLabels(shop, 7, ["a"], []);
      yield* copyState.changeCopiedLabels(shop, 8, ["a"], []);
      yield* copyState.changeCopiedLabels(shop, 7, ["b"], []);

      assert.deepStrictEqual(plain(yield* countsOf(sql)), [
        { repository: shop, number: 7, count: 3 },
        { repository: shop, number: 8, count: 2 },
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("counts a change of an issue with no row, and stores no labels", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;

      yield* (yield* CopyState).changeCopiedLabels("Acme/Shop", 9, ["a"], []);

      assert.deepStrictEqual(plain(yield* countsOf(sql)), [
        { repository: shop, number: 9, count: 1 },
      ]);
    }).pipe(Effect.provide(services)),
  );
});

const addWorkstream = (sql: SqlClient.SqlClient, repository: string, number: number) =>
  sql`INSERT INTO workstreams (repository, number, state, title) VALUES (${repository}, ${number}, 'open', 'W')`;

const addTreeIssue = (
  sql: SqlClient.SqlClient,
  repository: string,
  number: number,
  workstreamNumber: number,
  workstreamRepository = repository,
) =>
  sql`INSERT INTO issues (repository, number, title, body, state, author, kind, workstream, metadata)
      VALUES (${repository}, ${number}, 'T', '', 'open', 'owner', 'task',
              (SELECT id FROM workstreams WHERE repository = ${workstreamRepository} AND number = ${workstreamNumber}),
              json_object('github', json_object('labels', json('[]'))))`;

const url = (name: string) => `https://api.github.com/repos/${name}`;

const cursorsOf = (sql: SqlClient.SqlClient) =>
  sql<{ repository: string; endpoint: string }>`
    SELECT repository, endpoint FROM sync_cursors ORDER BY repository, endpoint`;

describe("isCopied and breakCopy", () => {
  it.effect("breakCopy clears the copy mark and records the repair", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO copied_repositories (repository) VALUES (${shop})`;
      const copyState = yield* CopyState;
      assert.strictEqual(yield* copyState.isCopied(shop), true);

      yield* copyState.breakCopy(shop);
      yield* copyState.breakCopy(shop);

      assert.strictEqual(yield* copyState.isCopied(shop), false);
      assert.deepStrictEqual(
        (yield* cursorsOf(sql)).map((row) => ({ ...row })),
        [{ repository: shop, endpoint: "copy_repair" }],
      );
    }).pipe(Effect.provide(services)),
  );
});

describe("forgetCopies", () => {
  it.effect("removes the copy of a repository that is not listed, and keeps the listed one", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addWorkstream(sql, shop, 1);
      yield* addWorkstream(sql, "acme/lost", 2);
      yield* addTreeIssue(sql, shop, 7, 1);
      yield* addTreeIssue(sql, "acme/lost", 8, 2);
      yield* sql`INSERT INTO copied_repositories (repository) VALUES ('acme/lost')`;
      yield* sql`INSERT INTO sync_cursors (repository, endpoint) VALUES ('acme/lost', 'issues'), ('acme/lost', 'ready_upgrade'), ('acme/lost', 'copy_repair'), ('acme/lost', 'issue_comments')`;

      yield* (yield* CopyState).forgetCopies([shop]);

      const workstreams = yield* sql<{ repository: string }>`SELECT repository FROM workstreams`;
      assert.deepStrictEqual(
        workstreams.map((row) => row.repository),
        [shop],
      );
      const issues = yield* sql<{ number: number }>`SELECT number FROM issues ORDER BY number`;
      assert.deepStrictEqual(
        issues.map((row) => row.number),
        [7],
      );
      assert.deepStrictEqual(
        (yield* cursorsOf(sql)).map((row) => ({ ...row })),
        [{ repository: "acme/lost", endpoint: "issue_comments" }],
      );
      assert.strictEqual(yield* (yield* CopyState).isCopied("acme/lost"), false);
      assert.strictEqual(yield* Ref.get(publishes), 1);
    }).pipe(Effect.provide(services)),
  );
});

describe("updateCopiedIssue", () => {
  it.effect("changes the author and the sorted labels, and tells if the copy changed", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addIssue(sql, 7, ["bug"]);
      const copyState = yield* CopyState;

      assert.strictEqual(yield* copyState.updateCopiedIssue(shop, 7, "owner", ["bug"], 0), false);
      assert.strictEqual(yield* copyState.updateCopiedIssue(shop, 7, "other", ["bug"], 0), true);
      assert.strictEqual(yield* copyState.updateCopiedIssue(shop, 7, "other", ["bug"], 0), false);
      assert.deepStrictEqual(yield* labelsOf(sql, 7), ["bug"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("writes labels of a read that no local change followed", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addIssue(sql, 7, ["bug"]);

      const changed = yield* (yield* CopyState).updateCopiedIssue(
        shop,
        7,
        "owner",
        ["zed", "bug"],
        0,
      );

      assert.strictEqual(changed, true);
      assert.deepStrictEqual(yield* labelsOf(sql, 7), ["bug", "zed"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("keeps the labels when a local change followed the read", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addIssue(sql, 7, ["bug"]);
      const copyState = yield* CopyState;
      yield* copyState.changeCopiedLabels(shop, 7, ["mobius:ready"], []);

      const changed = yield* copyState.updateCopiedIssue(shop, 7, "owner", [], 0);

      assert.strictEqual(changed, false);
      assert.deepStrictEqual(yield* labelsOf(sql, 7), ["bug", "mobius:ready"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("changes nothing for an issue with no row", () =>
    Effect.gen(function* () {
      yield* reset;
      assert.strictEqual(
        yield* (yield* CopyState).updateCopiedIssue(shop, 9, "owner", ["a"], 0),
        false,
      );
    }).pipe(Effect.provide(services)),
  );
});

describe("copiedWorkstreamOf", () => {
  it.effect("gives an open Workstream itself, and the Workstream of a tree issue", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addWorkstream(sql, shop, 1);
      yield* addTreeIssue(sql, shop, 7, 1);
      yield* addTreeIssue(sql, "acme/api", 3, 1, shop);
      const copyState = yield* CopyState;

      assert.deepStrictEqual(yield* copyState.copiedWorkstreamOf(shop, 1, url("Acme/Shop")), {
        workstream: 1,
        known: true,
      });
      assert.deepStrictEqual(yield* copyState.copiedWorkstreamOf(shop, 7, url(shop)), {
        workstream: 1,
        known: true,
      });
      assert.deepStrictEqual(yield* copyState.copiedWorkstreamOf(shop, 3, url("acme/api")), {
        workstream: 1,
        known: true,
      });
      assert.deepStrictEqual(yield* copyState.copiedWorkstreamOf(shop, 3, url(shop)), {
        workstream: 0,
        known: false,
      });
    }).pipe(Effect.provide(services)),
  );
});

const plain = (rows: ReadonlyArray<{ repository: string; number: number; count: number }>) =>
  rows.map(({ repository, number, count }) => ({ repository, number, count }));
