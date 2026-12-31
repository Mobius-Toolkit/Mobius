import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { Octokit } from "@octokit/core";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { GitHub, type Repository, UnknownRepository } from "../src/GitHub.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { IssueStarts } from "../src/IssueStarts.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";

interface FakeIssue {
  readonly number: number;
  readonly state: string;
  readonly labels: ReadonlyArray<string>;
  readonly pullRequest?: boolean;
  readonly events: ReadonlyArray<{ id: number; label: string; actor: string | null }>;
}

const issues = new Map<number, FakeIssue>();
const requests: Array<string> = [];
const publishes = Ref.makeUnsafe(0);

const jsonResponse = (body: object, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const issueBody = (issue: FakeIssue) => ({
  id: 1000 + issue.number,
  number: issue.number,
  title: `Issue ${issue.number}`,
  body: null,
  state: issue.state,
  user: { login: "owner" },
  labels: issue.labels.map((name) => ({ name })),
  ...(issue.pullRequest === true ? { pull_request: {} } : {}),
});

const fakeFetch = async (url: string | URL | Request) => {
  const address = new URL(String(url));
  requests.push(`${address.pathname}${address.search}`);
  const events = /\/issues\/(\d+)\/events$/.exec(address.pathname);
  if (events !== null) {
    const found = issues.get(Number(events[1]));
    return jsonResponse(
      (found?.events ?? []).map((event) => ({
        id: event.id,
        event: "labeled",
        label: { name: event.label },
        actor: event.actor === null ? null : { login: event.actor },
      })),
    );
  }
  if (address.pathname.endsWith("/issues")) {
    const label = address.searchParams.get("labels");
    return jsonResponse(
      [...issues.values()]
        .filter((issue) => issue.state === "open" && issue.labels.includes(label ?? ""))
        .map(issueBody),
    );
  }
  const single = /\/issues\/(\d+)$/.exec(address.pathname);
  const found = single === null ? undefined : issues.get(Number(single[1]));
  return found === undefined
    ? jsonResponse({ message: "Not Found" }, 404)
    : jsonResponse(issueBody(found));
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

const startsLayer = IssueStarts.layer.pipe(
  Layer.provide([
    Layer.mock(GitHub)({
      repository: (fullName) =>
        fullName === shop
          ? Effect.succeed(repository(fullName))
          : Effect.fail(new UnknownRepository({ fullName })),
    }),
    Layer.mock(GoSocket)({ publishWorkstreams: Ref.update(publishes, (count) => count + 1) }),
  ]),
);

const database = Layer.unwrap(
  testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
).pipe(Layer.provideMerge(BunServices.layer));

const services = startsLayer.pipe(Layer.provideMerge(database));

const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const table of ["incoming_changes", "sync_cursors", "issues", "copied_repositories"]) {
    yield* sql.unsafe(`DELETE FROM ${table}`);
  }
  issues.clear();
  requests.length = 0;
  yield* Ref.set(publishes, 0);
});

const addIssue = (issue: FakeIssue) => issues.set(issue.number, issue);

const rowOf = (sql: SqlClient.SqlClient, number: number) =>
  sql<{
    state: string;
    kind: string;
    triage: number;
    author: string;
    start_requested_by: string;
    start_requested_at: string | null;
    metadata: string;
  }>`SELECT state, kind, triage, author, start_requested_by, start_requested_at, metadata
     FROM issues WHERE repository = ${shop} AND number = ${number}`.pipe(
    Effect.map((rows) => rows[0]),
  );

const incoming = (sql: SqlClient.SqlClient) =>
  sql<{ external_id: string; number: number; actor: string; metadata: string; status: string }>`
    SELECT external_id, number, actor, metadata, status FROM incoming_changes ORDER BY external_id`;

const open = (number: number, labels: ReadonlyArray<string> = []): FakeIssue => ({
  number,
  state: "open",
  labels,
  events: [],
});

describe("requestStart", () => {
  it.effect("adds the row of an open issue that has none, with its Start", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      addIssue(open(41, ["mobius:triage", "mobius:project"]));

      const started = yield* (yield* IssueStarts).requestStart(shop, 41, "owner");

      const row = yield* rowOf(sql, 41);
      assert.isTrue(started);
      assert.strictEqual(row?.start_requested_by, "owner");
      assert.isNotNull(row?.start_requested_at);
      assert.strictEqual(row?.state, "open");
      assert.strictEqual(row?.kind, "project");
      assert.strictEqual(row?.triage, 1);
      assert.strictEqual(row?.author, "owner");
      assert.deepStrictEqual(JSON.parse(row?.metadata ?? ""), {
        github: { id: 1041, labels: ["mobius:project", "mobius:triage"] },
      });
      assert.strictEqual(yield* Ref.get(publishes), 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("stores nothing for an issue that GitHub does not give or gives closed", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      addIssue({ ...open(42), state: "closed" });

      const missing = yield* (yield* IssueStarts).requestStart(shop, 41, "owner");
      const closed = yield* (yield* IssueStarts).requestStart(shop, 42, "owner");

      assert.isFalse(missing);
      assert.isFalse(closed);
      assert.strictEqual((yield* sql`SELECT count(*) AS count FROM issues`)[0]?.["count"], 0);
      assert.strictEqual(yield* Ref.get(publishes), 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect("keeps the fields of a row that exists, and makes no GitHub read", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO issues (repository, number, title, body, state, author, kind)
        VALUES (${shop}, 41, 'Old title', '', 'open', 'someone', 'task')`;

      const started = yield* (yield* IssueStarts).requestStart(shop, 41, "ui");

      const row = yield* rowOf(sql, 41);
      assert.isTrue(started);
      assert.strictEqual(row?.start_requested_by, "ui");
      assert.strictEqual(row?.author, "someone");
      assert.deepStrictEqual(requests, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("sets no Start on a closed row", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO issues (repository, number, title, body, state, author, kind)
        VALUES (${shop}, 41, 'Done', '', 'closed', 'someone', 'task')`;

      yield* (yield* IssueStarts).requestStart(shop, 41, "ui");

      assert.strictEqual((yield* rowOf(sql, 41))?.start_requested_by, "");
    }).pipe(Effect.provide(services)),
  );
});

describe("clearStart", () => {
  it.effect("clears the Start, and publishes only when it cleared one", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO issues (repository, number, title, body, state, author, kind, start_requested_at, start_requested_by)
        VALUES (${shop}, 41, 'T', '', 'open', 'someone', 'task', '2026-12-01T10:00:00Z', 'owner')`;

      yield* (yield* IssueStarts).clearStart(shop, 41);
      yield* (yield* IssueStarts).clearStart(shop, 41);

      const row = yield* rowOf(sql, 41);
      assert.isNull(row?.start_requested_at);
      assert.strictEqual(row?.start_requested_by, "");
      assert.strictEqual(yield* Ref.get(publishes), 1);
    }).pipe(Effect.provide(services)),
  );
});

const ready = (id: number, actor: string | null) => ({ id, label: "mobius:ready", actor });

describe("start", () => {
  it.effect("clears the copied repositories", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO copied_repositories (repository) VALUES (${shop})`;

      yield* Effect.void.pipe(Effect.provide(startsLayer));

      assert.lengthOf(yield* sql`SELECT 1 FROM copied_repositories`, 0);
    }).pipe(Effect.provide(database)),
  );
});

describe("upgradeReadyStarts", () => {
  it.effect(
    "records the last add of mobius:ready as an incoming start change and deletes the cursor",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO sync_cursors (repository, endpoint) VALUES (${shop}, 'ready_upgrade')`;
        addIssue({
          ...open(41, ["mobius:ready"]),
          events: [ready(7, "first"), ready(9, "owner")],
        });
        addIssue({ ...open(42, ["mobius:ready"]), events: [ready(11, null)] });
        addIssue({
          ...open(43, ["mobius:ready"]),
          pullRequest: true,
          events: [ready(13, "owner")],
        });
        addIssue({ ...open(44), events: [ready(15, "owner")] });

        yield* (yield* IssueStarts).upgradeReadyStarts(shop);

        assert.deepStrictEqual(yield* incoming(sql), [
          {
            external_id: "9",
            number: 41,
            actor: "owner",
            metadata: '{"label":"mobius:ready","upgrade":true}',
            status: "pending",
          },
        ]);
        assert.lengthOf(yield* sql`SELECT 1 FROM sync_cursors`, 0);
      }).pipe(Effect.provide(services)),
  );

  it.effect("converts on the first poll of a copied repository that has no issues cursor", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO copied_repositories (repository) VALUES (${shop})`;
      addIssue({ ...open(41, ["mobius:ready"]), events: [ready(9, "owner")] });

      yield* (yield* IssueStarts).upgradeReadyStarts(shop);

      assert.lengthOf(yield* incoming(sql), 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("reads nothing when the repository is not copied or has an issues cursor", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      addIssue({ ...open(41, ["mobius:ready"]), events: [ready(9, "owner")] });

      yield* (yield* IssueStarts).upgradeReadyStarts(shop);
      yield* sql`INSERT INTO copied_repositories (repository) VALUES (${shop})`;
      yield* sql`INSERT INTO sync_cursors (repository, endpoint) VALUES (${shop}, 'issues')`;
      yield* (yield* IssueStarts).upgradeReadyStarts(shop);

      assert.deepStrictEqual(requests, []);
      assert.lengthOf(yield* incoming(sql), 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect("adds no second change for an event that is known", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO sync_cursors (repository, endpoint) VALUES (${shop}, 'ready_upgrade')`;
      yield* sql`INSERT INTO incoming_changes (integration, external_id, repository, number, field, change, actor, metadata, status, created_at)
        VALUES ('github', '9', ${shop}, 41, 'start', 'labeled', 'owner', '{}', 'done', '2026-12-01T10:00:00Z')`;
      addIssue({ ...open(41, ["mobius:ready"]), events: [ready(9, "owner")] });

      yield* (yield* IssueStarts).upgradeReadyStarts(shop);

      assert.deepStrictEqual(
        (yield* incoming(sql)).map((row) => row.status),
        ["done"],
      );
    }).pipe(Effect.provide(services)),
  );
});
