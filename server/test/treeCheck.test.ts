import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Octokit } from "@octokit/core";
import { Effect, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { CopyState } from "../src/CopyState.ts";
import { GitHub, type Repository, UnknownRepository } from "../src/GitHub.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { TreeCheck } from "../src/TreeCheck.ts";
import { testDatabase } from "./testDatabase.ts";

const publishes = Ref.makeUnsafe(0);
const copied = new Set<string>();
const subIssues = new Map<string, ReadonlyArray<object>>();
const blockedBy = new Map<string, ReadonlyArray<object>>();
const events = new Map<string, ReadonlyArray<object>>();

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const issue = (
  repository: string,
  number: number,
  options: {
    readonly state?: string;
    readonly labels?: ReadonlyArray<string>;
    readonly blockedBy?: number;
    readonly author?: string;
  } = {},
) => ({
  id: 9000 + number,
  number,
  title: `Issue ${number}`,
  body: "",
  state: options.state ?? "open",
  user: { login: options.author ?? "alice" },
  labels: (options.labels ?? []).map((name) => ({ name })),
  repository_url: `https://api.github.com/repos/${repository}`,
  sub_issues_summary: { total: 0 },
  issue_dependencies_summary: { total_blocked_by: options.blockedBy ?? 0 },
});

const otherIssue = (repository: string, number: number) => ({
  number,
  repository: { full_name: repository },
});

const event = (
  id: number,
  name: string,
  actor: string,
  other: Partial<Record<"parent_issue" | "sub_issue" | "blocked_by", object>>,
) => ({
  id,
  event: name,
  actor: { login: actor },
  created_at: "2027-01-01T00:00:00Z",
  ...other,
});

const fakeFetch = async (url: string | URL | Request) => {
  const address = new URL(String(url));
  const match =
    /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/(sub_issues|dependencies\/blocked_by|events)$/.exec(
      address.pathname,
    );
  if (match === null || address.searchParams.get("page") !== "1") {
    return jsonResponse([]);
  }
  const key = `${match[1]}#${match[2]}`;
  const source = match[3] === "sub_issues" ? subIssues : match[3] === "events" ? events : blockedBy;
  return jsonResponse(source.get(key) ?? []);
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

const services = TreeCheck.layer.pipe(
  Layer.provide([
    Layer.mock(GitHub)({
      repository: (fullName) =>
        readable.includes(fullName)
          ? Effect.succeed(repository(fullName))
          : Effect.fail(new UnknownRepository({ fullName })),
    }),
    Layer.mock(GoSocket)({ publishWorkstreams: Ref.update(publishes, (count) => count + 1) }),
    Layer.mock(CopyState)({ isCopied: (name) => Effect.succeed(copied.has(name)) }),
  ]),
  Layer.provideMerge(database),
);

const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM own_writes`;
  yield* sql`DELETE FROM incoming_changes`;
  yield* sql`DELETE FROM outgoing_changes`;
  yield* sql`DELETE FROM blockers`;
  yield* sql`DELETE FROM issues`;
  yield* sql`DELETE FROM workstreams`;
  yield* sql`INSERT INTO workstreams (id, repository, number, state, title)
    VALUES (1, 'owner/shop', 1, 'open', 'Shop')`;
  yield* sql`INSERT INTO issues (id, repository, number, title, body, state, author, workstream, parent)
    VALUES (10, 'owner/shop', 10, 'A', '', 'open', 'alice', 1, NULL)`;
  copied.clear();
  copied.add("owner/shop");
  subIssues.clear();
  blockedBy.clear();
  events.clear();
  yield* Ref.set(publishes, 0);
});

const incoming = (sql: SqlClient.SqlClient) =>
  sql<{
    repository: string;
    number: number;
    field: string;
    change: string;
    actor: string;
    status: string;
    metadata: string;
  }>`SELECT repository, number, field, change, actor, status, metadata FROM incoming_changes ORDER BY id`;

const created = (number: number, author: string) => ({
  repository: "owner/shop",
  number,
  author,
  parentRepository: "",
  parentNumber: 0,
  bucket: 0,
});

describe("TreeCheck.check", () => {
  it.effect("records a sub-issue that a person added to the Workstream", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const tree = yield* TreeCheck;
      subIssues.set("owner/shop#1", [issue("owner/shop", 10), issue("owner/shop", 7)]);
      events.set("owner/shop#7", [
        event(71, "parent_issue_added", "alice", { parent_issue: otherIssue("owner/shop", 1) }),
      ]);

      const touched = yield* tree.check("owner/shop", []);

      assert.deepStrictEqual(touched, ["owner/shop"]);
      assert.deepStrictEqual(yield* incoming(sql), [
        {
          repository: "owner/shop",
          number: 7,
          field: "parent",
          change: "added",
          actor: "alice",
          status: "pending",
          metadata: JSON.stringify({ parent_repository: "owner/shop", parent: 1 }),
        },
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "marks an add of the App done when an own write matches, and deletes the own write",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        const tree = yield* TreeCheck;
        yield* sql`INSERT INTO own_writes (integration, repository, number, field, metadata, created_at)
        VALUES ('github', 'owner/shop', 7, 'parent',
                '{"change":"added","parent_repository":"owner/shop","parent":1}', '2027-01-01T00:00:00Z')`;
        subIssues.set("owner/shop#1", [issue("owner/shop", 10), issue("owner/shop", 7)]);
        events.set("owner/shop#7", [
          event(72, "parent_issue_added", "mobius[bot]", {
            parent_issue: otherIssue("owner/shop", 1),
          }),
        ]);

        yield* tree.check("owner/shop", []);

        const rows = yield* incoming(sql);
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(rows[0]?.status, "done");
        assert.deepStrictEqual(yield* sql`SELECT id FROM own_writes`, []);
      }).pipe(Effect.provide(services)),
  );

  it.effect("records a copied issue that is no longer a sub-issue", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const tree = yield* TreeCheck;
      subIssues.set("owner/shop#1", []);
      events.set("owner/shop#10", [
        event(101, "parent_issue_removed", "alice", { parent_issue: otherIssue("owner/shop", 1) }),
      ]);

      const touched = yield* tree.check("owner/shop", []);

      assert.deepStrictEqual(touched, ["owner/shop"]);
      const rows = yield* incoming(sql);
      assert.strictEqual(rows[0]?.change, "removed");
      assert.strictEqual(rows[0]?.number, 10);
      assert.strictEqual(rows[0]?.status, "pending");
    }).pipe(Effect.provide(services)),
  );

  it.effect("records a blocker that a person added on GitHub", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const tree = yield* TreeCheck;
      subIssues.set("owner/shop#1", [issue("owner/shop", 10, { blockedBy: 1 })]);
      blockedBy.set("owner/shop#10", [issue("acme/lib", 5)]);
      events.set("owner/shop#10", [
        event(102, "blocked_by_added", "alice", { blocked_by: otherIssue("acme/lib", 5) }),
      ]);

      const touched = yield* tree.check("owner/shop", []);

      assert.deepStrictEqual(touched, ["owner/shop"]);
      assert.deepStrictEqual(yield* incoming(sql), [
        {
          repository: "owner/shop",
          number: 10,
          field: "blockers",
          change: "added",
          actor: "alice",
          status: "pending",
          metadata: JSON.stringify({ blocker_repository: "acme/lib", blocker: 5 }),
        },
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("stores the buckets of the Workstream and the bucket of each issue in them", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const tree = yield* TreeCheck;
      subIssues.set("owner/shop#1", [issue("owner/shop", 20, { labels: ["mobius:bucket"] })]);
      subIssues.set("owner/shop#20", [issue("owner/shop", 10)]);

      yield* tree.check("owner/shop", []);

      const [workstream] = yield* sql<{ buckets: string }>`
        SELECT json_extract(metadata, '$.github.buckets') AS buckets FROM workstreams WHERE id = 1`;
      assert.deepStrictEqual(JSON.parse(workstream?.buckets ?? "[]"), [
        { number: 20, state: "open", title: "Issue 20" },
      ]);
      const [row] = yield* sql<{ bucket: number }>`
        SELECT json_extract(metadata, '$.github.bucket') AS bucket FROM issues WHERE id = 10`;
      assert.strictEqual(row?.bucket, 20);
      assert.strictEqual(yield* Ref.get(publishes), 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("reads nothing of a repository with no complete copy", () =>
    Effect.gen(function* () {
      yield* reset;
      copied.clear();
      const tree = yield* TreeCheck;
      subIssues.set("owner/shop#1", [issue("owner/shop", 7)]);

      assert.deepStrictEqual(yield* tree.check("owner/shop", []), []);
    }).pipe(Effect.provide(services)),
  );
});

describe("TreeCheck.addedSubIssues", () => {
  it.effect("gives the open sub-issues in no tree with the actor of their add", () =>
    Effect.gen(function* () {
      yield* reset;
      const tree = yield* TreeCheck;
      subIssues.set("owner/shop#1", [
        issue("owner/shop", 10),
        issue("owner/shop", 7),
        issue("owner/shop", 8, { state: "closed" }),
        issue("owner/shop", 9),
      ]);
      events.set("owner/shop#7", [
        event(71, "parent_issue_added", "alice", { parent_issue: otherIssue("owner/shop", 1) }),
      ]);
      events.set("owner/shop#9", [
        event(91, "parent_issue_added", "mobius[bot]", {
          parent_issue: otherIssue("owner/shop", 1),
        }),
      ]);

      const found = yield* tree.addedSubIssues("owner/shop", 1, "owner/shop", 1);

      assert.deepStrictEqual(found, [
        {
          repository: "owner/shop",
          number: 7,
          actor: "alice",
          createdAt: "2027-01-01T00:00:00Z",
          byApp: false,
        },
        {
          repository: "owner/shop",
          number: 9,
          actor: "mobius[bot]",
          createdAt: "2027-01-01T00:00:00Z",
          byApp: true,
        },
      ]);
    }).pipe(Effect.provide(services)),
  );
});

describe("TreeCheck.appAddedIssues", () => {
  it.effect("gives the issues that the App created and added, and skips the others", () =>
    Effect.gen(function* () {
      yield* reset;
      const tree = yield* TreeCheck;
      events.set("owner/shop#7", [
        event(71, "parent_issue_added", "mobius[bot]", {
          parent_issue: otherIssue("owner/shop", 1),
        }),
      ]);
      events.set("owner/shop#8", [
        event(81, "parent_issue_added", "alice", { parent_issue: otherIssue("owner/shop", 1) }),
      ]);
      const found = yield* tree.appAddedIssues("owner/shop", 1, [
        created(7, "mobius[bot]"),
        created(8, "alice"),
        created(10, "mobius[bot]"),
      ]);

      assert.deepStrictEqual(found, [{ repository: "owner/shop", number: 7 }]);
    }).pipe(Effect.provide(services)),
  );
});
