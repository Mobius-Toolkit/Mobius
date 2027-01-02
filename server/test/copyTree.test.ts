import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Octokit } from "@octokit/core";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { CopyTree } from "../src/CopyTree.ts";
import { GitHub, type Repository, UnknownRepository } from "../src/GitHub.ts";
import { TreeCheck } from "../src/TreeCheck.ts";
import { testDatabase } from "./testDatabase.ts";

const subIssues = new Map<string, ReadonlyArray<object>>();
const blockedBy = new Map<string, ReadonlyArray<object>>();
let onRead: () => Promise<void> = () => Promise.resolve();
let appAdded: ReadonlyArray<number> = [];

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const issue = (
  repository: string,
  number: number,
  options: { readonly labels?: ReadonlyArray<string>; readonly author?: string } = {},
) => ({
  id: 9000 + number,
  number,
  title: `Issue ${number}`,
  body: "",
  state: "open",
  user: { login: options.author ?? "alice" },
  labels: (options.labels ?? []).map((name) => ({ name })),
  repository_url: `https://api.github.com/repos/${repository}`,
  issue_dependencies_summary: { total_blocked_by: 0 },
});

const fakeFetch = async (url: string | URL | Request) => {
  const address = new URL(String(url));
  const match =
    /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/(sub_issues|dependencies\/blocked_by)$/.exec(
      address.pathname,
    );
  if (match === null || address.searchParams.get("page") !== "1") {
    return jsonResponse([]);
  }
  await onRead();
  const source = match[3] === "sub_issues" ? subIssues : blockedBy;
  return jsonResponse(source.get(`${match[1]}#${match[2]}`) ?? []);
};

const repository = (fullName: string): Repository => {
  const [owner = "", name = ""] = fullName.split("/");
  return {
    fullName,
    owner,
    name,
    defaultBranch: "main",
    cloneUrl: "",
    appId: 1,
    appSlug: "mobius",
    octokit: new Octokit({ request: { fetch: fakeFetch } }),
    token: () => Effect.succeed(""),
    readToken: () => Effect.succeed(""),
  };
};

const database = Layer.unwrap(
  testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
).pipe(Layer.provideMerge(BunServices.layer));

const services = CopyTree.layer.pipe(
  Layer.provide([
    Layer.mock(GitHub)({
      repository: (fullName) =>
        fullName === "owner/shop"
          ? Effect.succeed(repository(fullName))
          : Effect.fail(new UnknownRepository({ fullName })),
    }),
    Layer.mock(TreeCheck)({
      appAddedIssues: () =>
        Effect.succeed(appAdded.map((number) => ({ repository: "owner/shop", number }))),
    }),
  ]),
  Layer.provideMerge(database),
);

const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM lead_events`;
  yield* sql`DELETE FROM chat_messages`;
  yield* sql`DELETE FROM recurring_tasks`;
  yield* sql`DELETE FROM outgoing_changes`;
  yield* sql`DELETE FROM blockers`;
  yield* sql`DELETE FROM issues`;
  yield* sql`DELETE FROM workstreams`;
  yield* sql`DELETE FROM label_changes`;
  yield* sql`INSERT INTO workstreams (id, repository, number, state, title, body)
    VALUES (1, 'owner/shop', 1, 'open', 'Shop', 'Goal')`;
  subIssues.clear();
  blockedBy.clear();
  onRead = () => Promise.resolve();
  appAdded = [];
});

const issueRows = (sql: SqlClient.SqlClient) =>
  sql<{
    number: number;
    workstream: number | null;
    parent: number | null;
    author: string;
  }>`SELECT number, workstream, parent, author FROM issues ORDER BY number`;

const image = {
  number: 1,
  title: "Shop",
  body: "Goal",
  createdAt: "2027-01-01T00:00:00Z",
  labels: ["mobius:workstream"],
};

describe("CopyTree.copyTree", () => {
  it.effect("adds only the issues that the App added, and keeps the rows that exist", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const tree = yield* CopyTree;
      yield* sql`INSERT INTO issues (id, repository, number, title, body, state, author, workstream, parent)
        VALUES (10, 'owner/shop', 10, 'A', '', 'open', 'alice', 1, NULL)`;
      subIssues.set("owner/shop#1", [
        issue("owner/shop", 10),
        issue("owner/shop", 7, { author: "mobius[bot]" }),
      ]);
      subIssues.set("owner/shop#10", [issue("owner/shop", 11, { author: "mallory" })]);
      appAdded = [7];

      yield* tree.copyTree("owner/shop", 1);

      assert.deepStrictEqual(
        (yield* issueRows(sql)).map((row) => [row.number, row.workstream, row.parent === null]),
        [
          [7, 1, true],
          [10, 1, true],
        ],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "keeps the labels of a copied issue that a local change changed after the read began",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        const tree = yield* CopyTree;
        yield* sql`INSERT INTO issues (id, repository, number, title, body, state, author, workstream, parent, metadata)
        VALUES (10, 'owner/shop', 10, 'A', '', 'open', 'alice', 1, NULL, '{"github":{"labels":["old"]}}')`;
        subIssues.set("owner/shop#1", [issue("owner/shop", 10)]);
        appAdded = [10];
        onRead = async () => {
          onRead = () => Promise.resolve();
          await Effect.runPromise(
            sql`UPDATE issues SET metadata = '{"github":{"labels":["new"]}}' WHERE id = 10`.pipe(
              Effect.andThen(
                sql`INSERT INTO label_changes (repository, number, count, changed_at)
                VALUES ('owner/shop', 10, 1, '2027-01-01T00:00:00Z')`,
              ),
            ),
          );
        };

        yield* tree.copyTree("owner/shop", 1);

        const rows = yield* sql<{ metadata: string }>`SELECT metadata FROM issues WHERE id = 10`;
        assert.deepStrictEqual(rows[0]?.metadata, '{"github":{"labels":["new"]}}');
      }).pipe(Effect.provide(services)),
  );
});

describe("CopyTree workstream rows", () => {
  it.effect("closes the row, deletes its recurring tasks, and tells the open creator Lead", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const tree = yield* CopyTree;
      yield* sql`INSERT INTO workstreams (id, repository, number, state, title, creator_workstream)
        VALUES (2, 'owner/shop', 2, 'open', 'Child', 1)`;

      const first = yield* tree.closeRow("owner/shop", 2, true);
      const again = yield* tree.closeRow("owner/shop", 2, true);

      assert.strictEqual(first.closed, true);
      assert.strictEqual(first.creator, 1);
      assert.strictEqual(first.title, "Child");
      assert.isAbove(first.changeId, 0);
      assert.strictEqual(again.closed, false);
    }).pipe(Effect.provide(services)),
  );

  it.effect("reopens a closed row with its tree, and gives no second change", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const tree = yield* CopyTree;
      yield* sql`UPDATE workstreams SET state = 'closed' WHERE id = 1`;
      subIssues.set("owner/shop#1", [issue("owner/shop", 10)]);

      const first = yield* tree.reopen("owner/shop", image, true);
      const again = yield* tree.reopen("owner/shop", image, true);

      assert.deepStrictEqual(
        [first.reopened, first.copyFailed, again.reopened],
        [true, false, false],
      );
      assert.deepStrictEqual(
        (yield* issueRows(sql)).map((row) => [row.number, row.workstream]),
        [[10, 1]],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("adds the row of an open Workstream with its tree, and removes both again", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const tree = yield* CopyTree;
      yield* sql`DELETE FROM workstreams`;
      subIssues.set("owner/shop#1", [issue("owner/shop", 10)]);

      const added = yield* tree.add("owner/shop", image, true);
      const removed = yield* tree.remove("owner/shop", 1);

      assert.deepStrictEqual([added.added, added.copyFailed, removed.deleted], [true, false, true]);
      assert.deepStrictEqual(yield* issueRows(sql), []);
    }).pipe(Effect.provide(services)),
  );
});

describe("CopyTree.syncTrees", () => {
  it.effect("rebuilds with no tree, keeps a tree with no break, and refreshes after a break", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const tree = yield* CopyTree;
      yield* sql`INSERT INTO sync_cursors (repository, endpoint)
        VALUES ('owner/shop', 'issues')`;
      subIssues.set("owner/shop#1", [issue("owner/shop", 10)]);

      const rebuilt = yield* tree.syncTrees("owner/shop");
      subIssues.set("owner/shop#1", [issue("owner/shop", 10), issue("owner/shop", 11)]);
      const kept = yield* tree.syncTrees("owner/shop");
      yield* sql`INSERT INTO sync_cursors (repository, endpoint)
        VALUES ('owner/shop', 'copy_repair')`;
      const refreshed = yield* tree.syncTrees("owner/shop");

      assert.deepStrictEqual([rebuilt, kept, refreshed], [true, false, true]);
      assert.deepStrictEqual(
        (yield* issueRows(sql)).map((row) => row.number),
        [10],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT 1 FROM sync_cursors WHERE endpoint = 'copy_repair'`,
        [],
      );
    }).pipe(Effect.provide(services)),
  );
});
