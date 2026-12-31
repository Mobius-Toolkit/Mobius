import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Octokit } from "@octokit/core";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { GitHub, type Repository } from "../src/GitHub.ts";
import { GoSession } from "../src/GoSession.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { IssueCreate } from "../src/IssueCreate.ts";
import { Slots } from "../src/Slots.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body: string;
}

const fake = {
  calls: [] as Array<Call>,
  // The status that a link to the issue of the key gives. The key is the number of the parent issue.
  statuses: new Map<number, number>(),
  direct: 0,
  issueStatus: 200,
};

const jsonResponse = (body: object, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const fakeFetch = async (url: string | URL | Request, init?: RequestInit) => {
  const path = new URL(String(url)).pathname;
  const method = init?.method ?? "GET";
  fake.calls.push({ method, path, body: String(init?.body ?? "") });
  if (path.endsWith("/sub_issues") && method === "GET") {
    return jsonResponse(Array.from({ length: fake.direct }, (_, index) => ({ number: index })));
  }
  if (path.endsWith("/sub_issues")) {
    const parent = Number(path.split("/").at(-2));
    const status = fake.statuses.get(parent) ?? 201;
    return status < 300 ? jsonResponse({}, status) : jsonResponse({ message: "refused" }, status);
  }
  return fake.issueStatus === 200
    ? jsonResponse({ id: 7700, number: 9 })
    : jsonResponse({ message: "Not Found" }, fake.issueStatus);
};

const repository: Repository = {
  fullName: shop,
  owner: "acme",
  name: "shop",
  defaultBranch: "main",
  cloneUrl: "",
  appId: 1,
  appSlug: "mobius",
  octokit: new Octokit({ baseUrl: "http://github.test", request: { fetch: fakeFetch } }),
  token: () => Effect.succeed(""),
  readToken: () => Effect.succeed(""),
};

const services = IssueCreate.layer.pipe(
  Layer.provide([
    Layer.mock(GoSocket)({}),
    Layer.mock(GitHub)({
      repository: (name) =>
        name === shop
          ? Effect.succeed(repository)
          : Effect.fail({ _tag: "UnknownRepository" as const, name }).pipe(
              Effect.catch(() => Effect.die("unknown repository")),
            ),
    }),
    Layer.mock(Slots)({}),
    Layer.mock(GoSession)({}),
  ]),
  Layer.provideMerge(
    Layer.unwrap(
      testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
    ),
  ),
  Layer.provideMerge(BunServices.layer),
);

const workstreamMetadata = JSON.stringify({
  github: {
    buckets: [
      { number: 50, state: "open" },
      { number: 51, state: "open" },
      { number: 52, state: "closed" },
    ],
  },
});

// Row 1 is the parent with number 20. Row 2 is the child with number 30 and the parent row 1. Row 3 is a child of the
// Workstream issue.
const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const table of ["own_writes", "outgoing_changes", "issues", "workstreams"]) {
    yield* sql.unsafe(`DELETE FROM ${table}`);
  }
  yield* sql`INSERT INTO workstreams (id, repository, number, state, title, metadata)
    VALUES (1, ${shop}, 12, 'open', 'Loyalty', ${workstreamMetadata})`;
  yield* sql`INSERT INTO issues (id, repository, number, title, body, state, author, workstream, parent, metadata)
    VALUES (1, ${shop}, 20, 'Parent', '', 'open', 'a', 1, NULL, '{"github":{"id":2020,"labels":[]}}'),
           (2, ${shop}, 30, 'Child', '', 'open', 'a', 1, 1, '{"github":{"id":3030,"labels":[]}}'),
           (3, ${shop}, 31, 'Loose', '', 'open', 'a', 1, NULL, '{"github":{"labels":[]}}')`;
  yield* sql`INSERT INTO outgoing_changes (id, integration, repository, issue, field, status, created_at)
    VALUES (10, 'github', ${shop}, 2, 'parent', 'pending', 'now'),
           (11, 'github', ${shop}, 3, 'parent', 'pending', 'now')`;
  fake.calls = [];
  fake.statuses = new Map();
  fake.direct = 0;
  fake.issueStatus = 200;
});

const status = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    id: number;
    status: string;
  }>`SELECT id, status FROM outgoing_changes ORDER BY id`;
});

const links = () => fake.calls.filter((call) => call.method === "POST");

describe("sendParent", () => {
  it.effect("links the issue below its parent row and marks the change sent", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;

      const answer = yield* (yield* IssueCreate).sendParent({
        repository: shop,
        issue: 2,
        change: 10,
      });

      assert.deepStrictEqual(answer, { waiting: false });
      assert.deepStrictEqual(
        links().map(({ path, body }) => ({ path, body: JSON.parse(body) })),
        [
          {
            path: "/repos/acme/shop/issues/20/sub_issues",
            body: { sub_issue_id: 3030, replace_parent: true },
          },
        ],
      );
      assert.deepStrictEqual((yield* status)[0], { id: 10, status: "sent" });
      const writes = yield* sql<{ field: string; number: number; metadata: string }>`
        SELECT field, number, metadata FROM own_writes`;
      assert.deepStrictEqual(
        writes.map((write) => ({ ...write, metadata: JSON.parse(write.metadata) })),
        [
          {
            field: "parent",
            number: 30,
            metadata: { parent_repository: shop, parent: 20, change: "added" },
          },
        ],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "links a row with no parent row below the Workstream issue after it reads the GitHub id",
    () =>
      Effect.gen(function* () {
        yield* reset;

        const answer = yield* (yield* IssueCreate).sendParent({
          repository: shop,
          issue: 3,
          change: 11,
        });

        assert.deepStrictEqual(answer, { waiting: false });
        assert.deepStrictEqual(
          links().map(({ path, body }) => ({ path, body: JSON.parse(body) })),
          [
            {
              path: "/repos/acme/shop/issues/12/sub_issues",
              body: { sub_issue_id: 7700, replace_parent: true },
            },
          ],
        );
        assert.deepStrictEqual((yield* status)[1], { id: 11, status: "sent" });
      }).pipe(Effect.provide(services)),
  );

  it.effect("waits while the parent row has no number", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE issues SET number = NULL WHERE id = 1`;

      const answer = yield* (yield* IssueCreate).sendParent({
        repository: shop,
        issue: 2,
        change: 10,
      });

      assert.deepStrictEqual(answer, { waiting: true });
      assert.deepStrictEqual(fake.calls, []);
      assert.deepStrictEqual((yield* status)[0], { id: 10, status: "pending" });
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses the change when the parent row is gone", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA foreign_keys = OFF`;
      yield* sql`DELETE FROM issues WHERE id = 1`;
      yield* sql`PRAGMA foreign_keys = ON`;

      const answer = yield* (yield* IssueCreate).sendParent({
        repository: shop,
        issue: 2,
        change: 10,
      });

      assert.deepStrictEqual(answer, { waiting: false });
      assert.deepStrictEqual((yield* status)[0], { id: 10, status: "refused" });
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses the change when the issue has no parent row and no Workstream", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE issues SET workstream = NULL, parent = NULL WHERE id = 3`;

      const answer = yield* (yield* IssueCreate).sendParent({
        repository: shop,
        issue: 3,
        change: 11,
      });

      assert.deepStrictEqual(answer, { waiting: false });
      assert.deepStrictEqual((yield* status)[1], { id: 11, status: "refused" });
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "refuses the change when GitHub refuses a link below a parent row, and deletes the own write",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        fake.statuses.set(20, 422);

        const answer = yield* (yield* IssueCreate).sendParent({
          repository: shop,
          issue: 2,
          change: 10,
        });

        assert.deepStrictEqual(answer, { waiting: false });
        assert.deepStrictEqual((yield* status)[0], { id: 10, status: "refused" });
        assert.deepStrictEqual(yield* sql`SELECT id FROM own_writes`, []);
      }).pipe(Effect.provide(services)),
  );

  it.effect("keeps the change pending after a server error", () =>
    Effect.gen(function* () {
      yield* reset;
      fake.statuses.set(20, 502);

      const answer = yield* (yield* IssueCreate).sendParent({
        repository: shop,
        issue: 2,
        change: 10,
      });

      assert.deepStrictEqual(answer, { waiting: true });
      assert.deepStrictEqual((yield* status)[0], { id: 10, status: "pending" });
    }).pipe(Effect.provide(services)),
  );

  it.effect("links below the next open bucket when GitHub refuses the Workstream issue", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      fake.statuses.set(12, 422);
      fake.statuses.set(51, 422);

      const answer = yield* (yield* IssueCreate).sendParent({
        repository: shop,
        issue: 3,
        change: 11,
      });

      assert.deepStrictEqual(answer, { waiting: false });
      assert.deepStrictEqual(
        links().map(({ path }) => path),
        [
          "/repos/acme/shop/issues/12/sub_issues",
          "/repos/acme/shop/issues/51/sub_issues",
          "/repos/acme/shop/issues/50/sub_issues",
        ],
      );
      assert.deepStrictEqual((yield* status)[1], { id: 11, status: "sent" });
      const [bucket] = yield* sql<{ bucket: number }>`
        SELECT json_extract(metadata, '$.github.bucket') AS bucket FROM issues WHERE id = 3`;
      assert.strictEqual(bucket?.bucket, 50);
      const writes = yield* sql<{ field: string }>`SELECT field FROM own_writes`;
      assert.deepStrictEqual(writes, [{ field: "bucket" }]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("waits when no bucket takes the issue and the Workstream issue is full", () =>
    Effect.gen(function* () {
      yield* reset;
      fake.statuses.set(12, 422);
      fake.statuses.set(50, 422);
      fake.statuses.set(51, 422);
      fake.direct = 100;

      const answer = yield* (yield* IssueCreate).sendParent({
        repository: shop,
        issue: 3,
        change: 11,
      });

      assert.deepStrictEqual(answer, { waiting: true });
      assert.deepStrictEqual((yield* status)[1], { id: 11, status: "pending" });
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "refuses the change when no bucket takes the issue and the Workstream issue has room",
    () =>
      Effect.gen(function* () {
        yield* reset;
        fake.statuses.set(12, 422);
        fake.statuses.set(50, 422);
        fake.statuses.set(51, 422);
        fake.direct = 3;

        const answer = yield* (yield* IssueCreate).sendParent({
          repository: shop,
          issue: 3,
          change: 11,
        });

        assert.deepStrictEqual(answer, { waiting: false });
        assert.deepStrictEqual((yield* status)[1], { id: 11, status: "refused" });
      }).pipe(Effect.provide(services)),
  );
});
