import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { IncomingTreeChanges } from "../src/IncomingTreeChanges.ts";
import { testDatabase } from "./testDatabase.ts";

const database = Layer.unwrap(
  testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
).pipe(Layer.provideMerge(BunServices.layer));

const services = IncomingTreeChanges.layer.pipe(Layer.provideMerge(database));

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM issues`;
  yield* sql`DELETE FROM workstreams`;
  yield* sql`INSERT INTO workstreams (id, repository, number, state, title)
    VALUES (1, 'owner/shop', 1, 'open', 'Shop')`;
  yield* sql`INSERT INTO issues (id, repository, number, title, body, state, author, workstream, parent)
    VALUES (10, 'owner/shop', 10, 'A', 'body', 'open', 'owner', 1, NULL),
           (11, 'owner/shop', 11, 'B', '', 'open', 'owner', 1, 10),
           (12, 'owner/shop', 12, 'C', '', 'open', 'owner', 1, 11),
           (13, 'owner/shop', 13, 'D', '', 'open', 'owner', 1, 10),
           (14, 'owner/shop', 14, 'Loose', '', 'open', 'owner', NULL, NULL)`;
});

describe("IncomingTreeChanges", () => {
  it.effect("gives the row of an issue in a Workstream tree", () =>
    Effect.gen(function* () {
      yield* seed;
      const tree = yield* IncomingTreeChanges;

      const found = yield* tree.treeIssueOf("owner/shop", 11);

      assert.isTrue(found.inTree);
      assert.strictEqual(found.issue?.id, 11);
      assert.strictEqual(found.issue?.workstreamRepository, "owner/shop");
      assert.strictEqual(found.issue?.workstreamNumber, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives a row with no Workstream as not in the tree, and no row as none", () =>
    Effect.gen(function* () {
      yield* seed;
      const tree = yield* IncomingTreeChanges;

      const loose = yield* tree.treeIssueOf("owner/shop", 14);
      const missing = yield* tree.treeIssueOf("owner/shop", 99);

      assert.isFalse(loose.inTree);
      assert.strictEqual(loose.issue?.id, 14);
      assert.isFalse(missing.inTree);
      assert.isNull(missing.issue);
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives the root and its descendants in breadth-first order", () =>
    Effect.gen(function* () {
      yield* seed;
      const tree = yield* IncomingTreeChanges;

      assert.deepStrictEqual(yield* tree.subtreeIDs(10), [10, 11, 13, 12]);
      assert.deepStrictEqual(yield* tree.subtreeIDs(12), [12]);
    }).pipe(Effect.provide(services)),
  );
});
