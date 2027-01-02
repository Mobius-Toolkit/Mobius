import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Octokit } from "@octokit/core";
import { Effect, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { GitHub, type Repository, UnknownRepository } from "../src/GitHub.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { OutgoingChanges } from "../src/OutgoingChanges.ts";
import { IncomingTreeChanges } from "../src/IncomingTreeChanges.ts";
import { testDatabase } from "./testDatabase.ts";

const publishes = Ref.makeUnsafe(0);
const requests: Array<string> = [];
const goCalls: Array<string> = [];

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const blockerIssue = (
  repository: string,
  number: number,
  labels: ReadonlyArray<string> = [],
  body = "text",
) => ({
  id: 5000 + number,
  number,
  title: `Blocker ${number}`,
  body,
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
  if (address.pathname === "/repos/owner/shop/issues/30") {
    return jsonResponse(
      blockerIssue(
        "owner/shop",
        30,
        ["mobius:project", "mobius:evergreen"],
        "text\n\n<!-- mobius:write 4 -->",
      ),
    );
  }
  if (address.pathname === "/repos/owner/shop/issues/31") {
    return jsonResponse(blockerIssue("owner/shop", 31, ["mobius:workstream"]));
  }
  if (address.pathname === "/repos/owner/shop/issues/10/sub_issues") {
    return jsonResponse(
      address.searchParams.get("page") === "1"
        ? [blockerIssue("other/hidden", 8), blockerIssue("owner/shop", 8)]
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
    Layer.mock(GoSocket)({
      publishWorkstreams: Ref.update(publishes, (count) => count + 1),
      setCopiedIssueState: (name, number, state) =>
        Effect.sync(() => {
          goCalls.push(`state ${name}#${number} ${state}`);
          return 1;
        }),
    }),
    Layer.mock(OutgoingChanges)({
      sendNow: (name, id) =>
        Effect.sync(() => {
          goCalls.push(`send ${name} ${id}`);
        }),
    }),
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
  yield* sql`DELETE FROM outgoing_changes`;
  yield* seed;
  requests.length = 0;
  goCalls.length = 0;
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

      assert.deepStrictEqual(answer, {});
      assert.deepStrictEqual(
        yield* sql`SELECT issue, field, text FROM outgoing_changes WHERE repository = 'owner/shop' AND number = 10`,
        [{ issue: 10, field: "blockers", text: null }],
      );
      assert.strictEqual(goCalls.length, 1);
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

      assert.deepStrictEqual(loose, {});
      assert.deepStrictEqual(missing, {});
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

      assert.deepStrictEqual(answer, {});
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

const parentChange = (
  number: number,
  change: string,
  parent: number,
  options: { repository?: string; parentRepository?: string; actor?: string } = {},
) => ({
  repository: options.repository ?? "owner/shop",
  number,
  change,
  actor: options.actor ?? "boss",
  metadata: JSON.stringify({
    parent_repository: options.parentRepository ?? "owner/shop",
    parent,
  }),
});

const rowOf = (sql: SqlClient.SqlClient, repositoryName: string, number: number) =>
  sql<{
    workstream: number | null;
    parent: number | null;
    kind: string;
    evergreen: number;
    body: string;
  }>`
    SELECT workstream, parent, kind, evergreen, body FROM issues
    WHERE repository = ${repositoryName} AND number = ${number}`;

describe("IncomingTreeChanges.applyParent", () => {
  it.effect("writes back to GitHub for an actor that is not trusted", () =>
    Effect.gen(function* () {
      yield* reset;
      const tree = yield* IncomingTreeChanges;
      const sql = yield* SqlClient.SqlClient;

      const inTree = yield* tree.applyParent("owner/shop", parentChange(11, "added", 13), false);
      const loose = yield* tree.applyParent("owner/shop", parentChange(14, "added", 13), false);
      const looseRemoved = yield* tree.applyParent(
        "owner/shop",
        parentChange(14, "removed", 13),
        false,
      );

      assert.deepStrictEqual(inTree, { added: false });
      assert.deepStrictEqual(loose, { added: false });
      assert.deepStrictEqual(looseRemoved, { added: false });
      assert.deepStrictEqual(
        yield* sql`SELECT number, issue, field, text FROM outgoing_changes ORDER BY id`,
        [
          { number: 11, issue: 11, field: "parent", text: null },
          {
            number: 14,
            issue: null,
            field: "parent",
            text: parentChange(14, "added", 13).metadata,
          },
        ],
      );
      assert.strictEqual(goCalls.length, 2);
      assert.strictEqual(yield* Ref.get(publishes), 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect("puts an issue with no row below a Workstream issue, and reads it from GitHub", () =>
    Effect.gen(function* () {
      yield* reset;
      const tree = yield* IncomingTreeChanges;
      const sql = yield* SqlClient.SqlClient;

      const answer = yield* tree.applyParent("owner/shop", parentChange(30, "added", 1), true);

      assert.isTrue(answer.added);
      assert.deepStrictEqual(yield* rowOf(sql, "owner/shop", 30), [
        { workstream: 1, parent: null, kind: "project", evergreen: 1, body: "text" },
      ]);
      assert.strictEqual(yield* Ref.get(publishes), 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("puts an issue below an issue of the tree of a Workstream", () =>
    Effect.gen(function* () {
      yield* reset;
      const tree = yield* IncomingTreeChanges;
      const sql = yield* SqlClient.SqlClient;

      yield* tree.applyParent("owner/shop", parentChange(30, "added", 11), true);

      assert.deepStrictEqual(
        (yield* rowOf(sql, "owner/shop", 30)).map(({ workstream, parent }) => ({
          workstream,
          parent,
        })),
        [{ workstream: 1, parent: 11 }],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("does not copy a Workstream issue", () =>
    Effect.gen(function* () {
      yield* reset;
      const tree = yield* IncomingTreeChanges;
      const sql = yield* SqlClient.SqlClient;

      const answer = yield* tree.applyParent("owner/shop", parentChange(31, "added", 1), true);

      assert.isFalse(answer.added);
      assert.deepStrictEqual(yield* rowOf(sql, "owner/shop", 31), []);
      assert.strictEqual(yield* Ref.get(publishes), 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "reads the child from the sub-issues of its parent when it cannot read its repository",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const tree = yield* IncomingTreeChanges;
        const sql = yield* SqlClient.SqlClient;

        const answer = yield* tree.applyParent(
          "owner/shop",
          parentChange(8, "added", 10, { repository: "other/hidden" }),
          true,
        );

        assert.isTrue(answer.added);
        assert.deepStrictEqual(requests, ["/repos/owner/shop/issues/10/sub_issues"]);
        assert.deepStrictEqual(
          (yield* rowOf(sql, "other/hidden", 8)).map(({ workstream, parent }) => ({
            workstream,
            parent,
          })),
          [{ workstream: 1, parent: 10 }],
        );
      }).pipe(Effect.provide(services)),
  );

  it.effect("accepts an added parent of the App only for an issue with no row in a tree", () =>
    Effect.gen(function* () {
      yield* reset;
      const tree = yield* IncomingTreeChanges;
      const sql = yield* SqlClient.SqlClient;

      const inTree = yield* tree.applyParent(
        "owner/shop",
        parentChange(13, "added", 11, { actor: "Mobius[bot]" }),
        false,
      );
      const removed = yield* tree.applyParent(
        "owner/shop",
        parentChange(14, "removed", 11, { actor: "mobius[bot]" }),
        false,
      );
      const added = yield* tree.applyParent(
        "owner/shop",
        parentChange(30, "added", 1, { actor: "mobius[bot]" }),
        false,
      );

      assert.isFalse(inTree.added);
      assert.isFalse(removed.added);
      assert.isTrue(added.added);
      assert.strictEqual((yield* rowOf(sql, "owner/shop", 13))[0]?.parent, 10);
    }).pipe(Effect.provide(services)),
  );

  it.effect("moves an issue with its subtree to another parent", () =>
    Effect.gen(function* () {
      yield* reset;
      const tree = yield* IncomingTreeChanges;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO workstreams (id, repository, number, state, title)
        VALUES (2, 'owner/shop', 2, 'open', 'Other')`;

      yield* tree.applyParent("owner/shop", parentChange(11, "added", 2), true);

      assert.deepStrictEqual(
        (yield* rowOf(sql, "owner/shop", 11)).map(({ workstream, parent }) => ({
          workstream,
          parent,
        })),
        [{ workstream: 2, parent: null }],
      );
      assert.strictEqual((yield* rowOf(sql, "owner/shop", 12))[0]?.workstream, 2);
      assert.strictEqual((yield* rowOf(sql, "owner/shop", 13))[0]?.workstream, 1);
      assert.strictEqual(yield* Ref.get(publishes), 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("does not move an issue below its own descendant", () =>
    Effect.gen(function* () {
      yield* reset;
      const tree = yield* IncomingTreeChanges;
      const sql = yield* SqlClient.SqlClient;

      yield* tree.applyParent("owner/shop", parentChange(10, "added", 12), true);

      assert.strictEqual((yield* rowOf(sql, "owner/shop", 10))[0]?.parent, null);
    }).pipe(Effect.provide(services)),
  );

  it.effect("detaches the subtree of a removed parent and deletes the unused rows", () =>
    Effect.gen(function* () {
      yield* reset;
      const tree = yield* IncomingTreeChanges;
      const sql = yield* SqlClient.SqlClient;

      yield* tree.applyParent("owner/shop", parentChange(11, "removed", 10), true);

      assert.deepStrictEqual(yield* rowOf(sql, "owner/shop", 11), []);
      assert.deepStrictEqual(yield* rowOf(sql, "owner/shop", 12), []);
      assert.strictEqual((yield* rowOf(sql, "owner/shop", 13))[0]?.workstream, 1);
      assert.strictEqual(yield* Ref.get(publishes), 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("detaches an issue in a tree when its new parent is in no open Workstream", () =>
    Effect.gen(function* () {
      yield* reset;
      const tree = yield* IncomingTreeChanges;
      const sql = yield* SqlClient.SqlClient;

      yield* tree.applyParent("owner/shop", parentChange(13, "added", 14), true);

      assert.deepStrictEqual(yield* rowOf(sql, "owner/shop", 13), []);
    }).pipe(Effect.provide(services)),
  );
});

const treeIssueChange = (
  number: number,
  field: string,
  change: string,
  metadata: object,
  actor = "owner",
) => ({
  repository: "owner/shop",
  number,
  field,
  change,
  actor,
  metadata: JSON.stringify(metadata),
});

const addProject = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO issues (id, repository, number, title, body, state, author, workstream, kind)
    VALUES (30, 'owner/shop', 30, 'P', 'old', 'open', 'owner', 1, 'task')`;
});

describe("IncomingTreeChanges.applyTreeIssue", () => {
  it.effect("renames an issue for a trusted actor and publishes the change", () =>
    Effect.gen(function* () {
      yield* reset;
      const tree = yield* IncomingTreeChanges;
      const sql = yield* SqlClient.SqlClient;

      const answer = yield* tree.applyTreeIssue(
        "owner/shop",
        treeIssueChange(11, "title", "renamed", { title: "New" }),
        true,
      );

      assert.deepStrictEqual(answer, { inTree: true });
      const rows = yield* sql<{ title: string }>`SELECT title FROM issues WHERE id = 11`;
      assert.strictEqual(rows[0]?.title, "New");
      assert.strictEqual(yield* Ref.get(publishes), 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("reads the body of the issue with no write marker for a trusted actor", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* addProject;
      const tree = yield* IncomingTreeChanges;
      const sql = yield* SqlClient.SqlClient;

      yield* tree.applyTreeIssue("owner/shop", treeIssueChange(30, "body", "edited", {}), true);

      const rows = yield* sql<{ body: string }>`SELECT body FROM issues WHERE id = 30`;
      assert.strictEqual(rows[0]?.body, "text");
    }).pipe(Effect.provide(services)),
  );

  it.effect("sets the state through Go for a trusted actor", () =>
    Effect.gen(function* () {
      yield* reset;
      const tree = yield* IncomingTreeChanges;

      yield* tree.applyTreeIssue("owner/shop", treeIssueChange(11, "state", "closed", {}), true);

      assert.deepStrictEqual(goCalls, ["state owner/shop#11 closed"]);
      assert.strictEqual(yield* Ref.get(publishes), 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("sets the project kind and the evergreen label from the issue on GitHub", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* addProject;
      const tree = yield* IncomingTreeChanges;
      const sql = yield* SqlClient.SqlClient;

      yield* tree.applyTreeIssue(
        "owner/shop",
        treeIssueChange(30, "kind", "labeled", { label: "mobius:project" }),
        true,
      );

      const rows = yield* sql<{ kind: string; evergreen: number }>`
        SELECT kind, evergreen FROM issues WHERE id = 30`;
      assert.deepStrictEqual(
        { kind: rows[0]?.kind, evergreen: rows[0]?.evergreen },
        { kind: "project", evergreen: 1 },
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("writes the field back through Go and changes nothing for an actor that may not", () =>
    Effect.gen(function* () {
      yield* reset;
      const tree = yield* IncomingTreeChanges;
      const sql = yield* SqlClient.SqlClient;

      const answer = yield* tree.applyTreeIssue(
        "owner/shop",
        treeIssueChange(11, "title", "renamed", { title: "New" }, "stranger"),
        false,
      );

      assert.deepStrictEqual(answer, { inTree: true });
      const issues = yield* sql<{ title: string }>`SELECT title FROM issues WHERE id = 11`;
      assert.strictEqual(issues[0]?.title, "B");
      const changes = yield* sql<{ id: number; issue: number; field: string; status: string }>`
        SELECT id, issue, field, status FROM outgoing_changes WHERE issue = 11`;
      assert.strictEqual(changes.length, 1);
      assert.strictEqual(changes[0]?.field, "title");
      assert.strictEqual(changes[0]?.status, "pending");
      assert.deepStrictEqual(goCalls, [`send owner/shop ${changes[0]?.id}`]);
      assert.strictEqual(yield* Ref.get(publishes), 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect("lets the App change the state only", () =>
    Effect.gen(function* () {
      yield* reset;
      const tree = yield* IncomingTreeChanges;

      yield* tree.applyTreeIssue(
        "owner/shop",
        treeIssueChange(11, "state", "closed", {}, "mobius[bot]"),
        false,
      );
      yield* tree.applyTreeIssue(
        "owner/shop",
        treeIssueChange(11, "title", "renamed", { title: "New" }, "mobius[bot]"),
        false,
      );

      assert.strictEqual(goCalls[0], "state owner/shop#11 closed");
      assert.strictEqual(goCalls.length, 2);
      assert.match(goCalls[1] ?? "", /^send owner\/shop /);
    }).pipe(Effect.provide(services)),
  );

  it.effect("changes nothing for an issue in no tree", () =>
    Effect.gen(function* () {
      yield* reset;
      const tree = yield* IncomingTreeChanges;

      const answer = yield* tree.applyTreeIssue(
        "owner/shop",
        treeIssueChange(14, "title", "renamed", { title: "New" }),
        true,
      );

      assert.deepStrictEqual(answer, { inTree: false });
      assert.strictEqual(yield* Ref.get(publishes), 0);
    }).pipe(Effect.provide(services)),
  );
});
