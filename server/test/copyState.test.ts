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
  yield* sql.unsafe("DELETE FROM issues");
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

const plain = (rows: ReadonlyArray<{ repository: string; number: number; count: number }>) =>
  rows.map(({ repository, number, count }) => ({ repository, number, count }));
