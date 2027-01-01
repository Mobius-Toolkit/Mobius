import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Octokit } from "@octokit/core";
import { Effect, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { GitHub, type Repository, UnknownRepository } from "../src/GitHub.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { IncomingTreeChanges } from "../src/IncomingTreeChanges.ts";
import { testDatabase } from "./testDatabase.ts";

const publishes = Ref.makeUnsafe(0);
const requests: Array<string> = [];

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const blockerIssue = (repository: string, number: number, labels: ReadonlyArray<string> = []) => ({
  id: 5000 + number,
  number,
  title: `Blocker ${number}`,
  body: "text",
  state: "open",
  user: { login: "maker" },
  labels: labels.map((name) => ({ name })),
  repository_url: `https://api.github.com/repos/${repository}`,
});

const fakeFetch = async (url: string | URL | Request) => {
  const address = new URL(String(url));
  requests.push(address.pathname);
  if (address.pathname === "/repos/acme/lib/issues/5") {
    return jsonResponse(blockerIssue("acme/lib", 5, ["mobius:triage", "bug"]));
  }
  if (address.pathname === "/repos/owner/shop/issues/10/dependencies/blocked_by") {
    return jsonResponse(
      address.searchParams.get("page") === "1"
        ? [blockerIssue("other/hidden", 7), blockerIssue("owner/shop", 7)]
        : [],
    );
  }
  return jsonResponse({ message: "Not Found" }, 404);
};

const readable = ["owner/shop", "acme/lib"];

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

const services = IncomingTreeChanges.layer.pipe(
  Layer.provide([
    Layer.mock(GitHub)({
      repository: (fullName) =>
        readable.includes(fullName)
          ? Effect.succeed(repository(fullName))
          : Effect.fail(new UnknownRepository({ fullName })),
    }),
    Layer.mock(GoSocket)({ publishWorkstreams: Ref.update(publishes, (count) => count + 1) }),
  ]),
  Layer.provideMerge(database),
);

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

const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM blockers`;
  yield* seed;
  requests.length = 0;
  yield* Ref.set(publishes, 0);
});

const blockerChange = (
  number: number,
  change: string,
  blockerRepository: string,
  blocker: number,
) => ({
  repository: "owner/shop",
  number,
  change,
  metadata: JSON.stringify({ blocker_repository: blockerRepository, blocker }),
});

const blockersOf = (sql: SqlClient.SqlClient, issue: number) =>
  sql<{ repository: string; number: number }>`
    SELECT i.repository, i.number FROM blockers b JOIN issues i ON i.id = b.blocker
    WHERE b.issue = ${issue} ORDER BY i.number`;

describe("IncomingTreeChanges.applyBlockers", () => {
  it.effect("gives the issue row for an actor that is not trusted, and changes nothing", () =>
    Effect.gen(function* () {
      yield* reset;
      const tree = yield* IncomingTreeChanges;
      const sql = yield* SqlClient.SqlClient;

      const answer = yield* tree.applyBlockers(
        "owner/shop",
        blockerChange(10, "added", "acme/lib", 5),
        false,
      );

      assert.deepStrictEqual(answer, { writeBack: 10 });
      assert.deepStrictEqual(yield* blockersOf(sql, 10), []);
      assert.strictEqual(yield* Ref.get(publishes), 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect("ignores an issue that is in no Workstream tree or has no row", () =>
    Effect.gen(function* () {
      yield* reset;
      const tree = yield* IncomingTreeChanges;

      const loose = yield* tree.applyBlockers(
        "owner/shop",
        blockerChange(14, "added", "acme/lib", 5),
        true,
      );
      const missing = yield* tree.applyBlockers(
        "owner/shop",
        blockerChange(99, "added", "acme/lib", 5),
        false,
      );

      assert.deepStrictEqual(loose, { writeBack: null });
      assert.deepStrictEqual(missing, { writeBack: null });
      assert.deepStrictEqual(requests, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("reads a blocker with no row from its repository and stores it", () =>
    Effect.gen(function* () {
      yield* reset;
      const tree = yield* IncomingTreeChanges;
      const sql = yield* SqlClient.SqlClient;

      const answer = yield* tree.applyBlockers(
        "owner/shop",
        blockerChange(10, "added", "acme/lib", 5),
        true,
      );

      assert.deepStrictEqual(answer, { writeBack: null });
      assert.deepStrictEqual(yield* blockersOf(sql, 10), [{ repository: "acme/lib", number: 5 }]);
      const rows = yield* sql<{
        title: string;
        author: string;
        kind: string;
        triage: number;
        metadata: string;
      }>`SELECT title, author, kind, triage, metadata FROM issues WHERE repository = 'acme/lib' AND number = 5`;
      assert.deepStrictEqual(rows, [
        {
          title: "Blocker 5",
          author: "maker",
          kind: "task",
          triage: 1,
          metadata: JSON.stringify({ github: { id: 5005, labels: ["bug", "mobius:triage"] } }),
        },
      ]);
      assert.strictEqual(yield* Ref.get(publishes), 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("links a blocker that has a row with no GitHub read", () =>
    Effect.gen(function* () {
      yield* reset;
      const tree = yield* IncomingTreeChanges;
      const sql = yield* SqlClient.SqlClient;

      yield* tree.applyBlockers("owner/shop", blockerChange(10, "added", "OWNER/Shop", 14), true);

      assert.deepStrictEqual(yield* blockersOf(sql, 10), [
        { repository: "owner/shop", number: 14 },
      ]);
      assert.deepStrictEqual(requests, []);
      assert.strictEqual(yield* Ref.get(publishes), 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "finds a blocker of a repository that the App cannot read in the blockers of the issue",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const tree = yield* IncomingTreeChanges;
        const sql = yield* SqlClient.SqlClient;

        yield* tree.applyBlockers(
          "owner/shop",
          blockerChange(10, "added", "other/hidden", 7),
          true,
        );

        assert.deepStrictEqual(yield* blockersOf(sql, 10), [
          { repository: "other/hidden", number: 7 },
        ]);
        assert.deepStrictEqual(requests, ["/repos/owner/shop/issues/10/dependencies/blocked_by"]);
      }).pipe(Effect.provide(services)),
  );

  it.effect("stores nothing when GitHub gives no blocker", () =>
    Effect.gen(function* () {
      yield* reset;
      const tree = yield* IncomingTreeChanges;
      const sql = yield* SqlClient.SqlClient;

      yield* tree.applyBlockers("owner/shop", blockerChange(10, "added", "acme/lib", 99), true);

      assert.deepStrictEqual(yield* blockersOf(sql, 10), []);
      assert.strictEqual(yield* Ref.get(publishes), 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect("removes a blocker and the row that nothing else holds", () =>
    Effect.gen(function* () {
      yield* reset;
      const tree = yield* IncomingTreeChanges;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO issues (id, repository, number, title, body, state, author, workstream)
        VALUES (20, 'acme/lib', 20, 'Far', '', 'open', 'owner', NULL)`;
      yield* sql`INSERT INTO blockers (issue, blocker) VALUES (10, 20), (10, 14)`;

      yield* tree.applyBlockers("owner/shop", blockerChange(10, "removed", "acme/lib", 20), true);

      assert.deepStrictEqual(yield* blockersOf(sql, 10), [
        { repository: "owner/shop", number: 14 },
      ]);
      const far = yield* sql`SELECT id FROM issues WHERE id = 20`;
      assert.deepStrictEqual(far, []);
      assert.strictEqual(yield* Ref.get(publishes), 1);
    }).pipe(Effect.provide(services)),
  );
});
