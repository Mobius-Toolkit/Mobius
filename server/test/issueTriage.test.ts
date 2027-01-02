import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { Octokit } from "@octokit/core";
import { assert, describe, it } from "@effect/vitest";
import { DateTime, Effect, Layer, Option, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { GitHub, type Repository, UnknownRepository } from "../src/GitHub.ts";
import { OutgoingChanges } from "../src/OutgoingChanges.ts";
import { IssueTriage } from "../src/IssueTriage.ts";
import { Triagers } from "../src/Triagers.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";

interface FakeIssue {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly state: string;
  readonly labels: ReadonlyArray<string>;
  readonly renames: ReadonlyArray<{ at: string; from: string }>;
  readonly edits: ReadonlyArray<{ at: string; body: string }>;
}

const issues = new Map<number, FakeIssue>();
const calls = Ref.makeUnsafe<ReadonlyArray<string>>([]);
let triaging = true;

const jsonResponse = (body: object, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const issueBody = (issue: FakeIssue) => ({
  id: 1000 + issue.number,
  number: issue.number,
  title: issue.title,
  body: issue.body,
  state: issue.state,
  user: { login: "mallory" },
  labels: issue.labels.map((name) => ({ name })),
});

const fakeFetch = async (url: string | URL | Request, init?: RequestInit) => {
  const address = new URL(String(url));
  if (address.pathname.endsWith("/graphql")) {
    const variables: { number: number; after: string | null } = JSON.parse(
      String(init?.body),
    ).variables;
    const edits = [...(issues.get(variables.number)?.edits ?? [])].toReversed();
    const start = Number(variables.after ?? 0);
    const nodes = edits.slice(start, start + 2);
    return jsonResponse({
      data: {
        repository: {
          issue: {
            page: {
              nodes: nodes.map((edit) => ({ editedAt: edit.at, diff: edit.body })),
              pageInfo: {
                hasNextPage: start + 2 < edits.length,
                endCursor: String(start + 2),
              },
            },
          },
        },
      },
    });
  }
  const events = /\/issues\/(\d+)\/events$/.exec(address.pathname);
  if (events !== null) {
    return jsonResponse(
      (issues.get(Number(events[1]))?.renames ?? []).map((rename, id) => ({
        id,
        event: "renamed",
        created_at: rename.at,
        rename: { from: rename.from, to: "Later" },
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
    octokit: new Octokit({ baseUrl: "http://github.test", request: { fetch: fakeFetch } }),
    token: () => Effect.succeed(""),
    readToken: () => Effect.succeed(""),
  };
};

const record = (call: string) => Ref.update(calls, (all) => [...all, call]);

const services = IssueTriage.layer.pipe(
  Layer.provide([
    Layer.mock(GitHub)({
      repository: (fullName) =>
        fullName === shop
          ? Effect.succeed(repository(fullName))
          : Effect.fail(new UnknownRepository({ fullName })),
    }),
    Layer.mock(Triagers)({
      stop: (repo, number) => record(`stop ${repo}#${number}`),
      restart: (repo, number) => record(`restart ${repo}#${number}`),
      triaging: (issue) =>
        record(`triaging ${issue.state} ${issue.labels.join(",")}`).pipe(Effect.as(triaging)),
    }),
    Layer.mock(OutgoingChanges)({
      sendNow: (repo, id) => record(`send ${repo} ${id}`),
    }),
  ]),
  Layer.provideMerge(
    Layer.unwrap(
      testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
    ),
  ),
  Layer.provideMerge(BunServices.layer),
);

const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const table of ["outgoing_changes", "sync_cursors", "issues"]) {
    yield* sql.unsafe(`DELETE FROM ${table}`);
  }
  issues.clear();
  triaging = true;
  yield* Ref.set(calls, []);
});

const open = (number: number, labels: ReadonlyArray<string> = []): FakeIssue => ({
  number,
  title: `Issue ${number}`,
  body: "Current body",
  state: "open",
  labels,
  renames: [],
  edits: [],
});

const rowOf = (sql: SqlClient.SqlClient, number: number) =>
  sql<{
    title: string;
    body: string;
    triage: number;
    author: string;
    workstream: number | null;
    metadata: string;
  }>`SELECT title, body, triage, author, workstream, metadata
     FROM issues WHERE repository = ${shop} AND number = ${number}`.pipe(
    Effect.map((rows) => rows[0]),
  );

const changes = (sql: SqlClient.SqlClient) =>
  sql<{ id: number; number: number; field: string; status: string }>`
    SELECT id, number, field, status FROM outgoing_changes ORDER BY id`;

const none = Option.none<DateTime.Utc>();

describe("setTriage", () => {
  it.effect("adds a row with no Workstream and the change, and starts the Triager again", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      issues.set(50, open(50, ["mobius:project"]));

      const changed = yield* (yield* IssueTriage).setTriage(shop, 50, true, none);

      const row = yield* rowOf(sql, 50);
      const [change] = yield* changes(sql);
      assert.isTrue(changed);
      assert.strictEqual(row?.triage, 1);
      assert.strictEqual(row?.workstream, null);
      assert.strictEqual(row?.title, "Issue 50");
      assert.strictEqual(row?.body, "Current body");
      assert.strictEqual(row?.author, "mallory");
      assert.deepStrictEqual(JSON.parse(row?.metadata ?? ""), {
        github: { id: 1050, labels: ["mobius:project"] },
      });
      assert.deepStrictEqual(
        { number: change?.number, field: change?.field, status: change?.status },
        { number: 50, field: "triage", status: "pending" },
      );
      assert.deepStrictEqual(yield* Ref.get(calls), [
        "triaging open mobius:project",
        `restart ${shop}#50`,
        `send ${shop} ${change?.id}`,
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("does not start the Triager of an issue that is not triaging", () =>
    Effect.gen(function* () {
      yield* reset;
      issues.set(50, open(50));
      triaging = false;

      yield* (yield* IssueTriage).setTriage(shop, 50, true, none);

      assert.deepStrictEqual(
        (yield* Ref.get(calls)).filter((call) => call.startsWith("restart")),
        [],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("stops the Triager and keeps the text of the row when the state changes to false", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO issues (repository, number, title, body, state, author, kind, triage)
        VALUES (${shop}, 50, 'Kept', 'Kept body', 'open', 'someone', 'task', 1)`;

      const changed = yield* (yield* IssueTriage).setTriage(shop, 50, false, none);

      const row = yield* rowOf(sql, 50);
      assert.isTrue(changed);
      assert.strictEqual(row?.triage, 0);
      assert.strictEqual(row?.title, "Kept");
      assert.strictEqual((yield* Ref.get(calls))[0], `stop ${shop}#50`);
      assert.strictEqual((yield* changes(sql)).length, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("tells no change and makes no GitHub read for a state that the row has", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO issues (repository, number, title, body, state, author, kind, triage)
        VALUES (${shop}, 50, 'Kept', '', 'open', 'someone', 'task', 1)`;

      const changed = yield* (yield* IssueTriage).setTriage(shop, 50, true, none);

      assert.isFalse(changed);
      assert.deepStrictEqual(
        (yield* Ref.get(calls)).map((call) => call.split(" ")[0]),
        ["send"],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("stores nothing for an issue with no row that GitHub does not give", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;

      const changed = yield* (yield* IssueTriage).setTriage(shop, 50, true, none);

      assert.isFalse(changed);
      assert.strictEqual((yield* sql`SELECT count(*) AS count FROM issues`)[0]?.["count"], 0);
      assert.deepStrictEqual(yield* changes(sql), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "gives the row the text of the time of the label event, from each page of the edits",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        issues.set(50, {
          ...open(50),
          title: "Third title",
          body: "Third body",
          renames: [
            { at: "2026-01-02T00:00:00Z", from: "First title" },
            { at: "2026-01-04T00:00:00Z", from: "Second title" },
          ],
          edits: [
            { at: "2026-01-01T00:00:00Z", body: "First body" },
            { at: "2026-01-03T00:00:00Z", body: "Second body" },
            { at: "2026-01-05T00:00:00Z", body: "Third body" },
            { at: "2026-01-06T00:00:00Z", body: "Fourth body" },
          ],
        });

        yield* (yield* IssueTriage).setTriage(
          shop,
          50,
          true,
          Option.some(DateTime.makeUnsafe("2026-01-03T12:00:00Z")),
        );

        const row = yield* rowOf(sql, 50);
        assert.strictEqual(row?.title, "Second title");
        assert.strictEqual(row?.body, "Second body");
      }).pipe(Effect.provide(services)),
  );

  it.effect("keeps the text of a row in a Workstream", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO issues (repository, number, title, body, state, author, kind, triage, workstream)
        VALUES (${shop}, 50, 'Tree title', 'Tree body', 'open', 'someone', 'task', 0, 1)`;
      issues.set(50, open(50));

      yield* (yield* IssueTriage).setTriage(shop, 50, true, none);

      const row = yield* rowOf(sql, 50);
      assert.strictEqual(row?.triage, 1);
      assert.strictEqual(row?.title, "Tree title");
      assert.strictEqual(row?.body, "Tree body");
    }).pipe(Effect.provide(services)),
  );
});

describe("addTriageRows", () => {
  it.effect("adds a row for each open issue with the label and no row, one time", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      issues.set(30, open(30, ["mobius:triage"]));
      issues.set(31, open(31));
      issues.set(32, { ...open(32, ["mobius:triage"]), state: "closed" });
      yield* sql`INSERT INTO issues (repository, number, title, body, state, author, kind, triage)
        VALUES (${shop}, 33, 'Kept', '', 'open', 'someone', 'task', 0)`;
      issues.set(33, open(33, ["mobius:triage"]));

      yield* (yield* IssueTriage).addTriageRows(shop);
      issues.set(34, open(34, ["mobius:triage"]));
      yield* (yield* IssueTriage).addTriageRows(shop);

      const added = yield* rowOf(sql, 30);
      assert.strictEqual(added?.triage, 1);
      assert.strictEqual(added?.workstream, null);
      assert.strictEqual(added?.author, "mallory");
      assert.isUndefined(yield* rowOf(sql, 31));
      assert.isUndefined(yield* rowOf(sql, 32));
      assert.strictEqual((yield* rowOf(sql, 33))?.triage, 0);
      assert.isUndefined(yield* rowOf(sql, 34));
      assert.deepStrictEqual(yield* changes(sql), []);
    }).pipe(Effect.provide(services)),
  );
});

describe("hasTriageState", () => {
  it.effect("is true for the label or a row", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO issues (repository, number, title, body, state, author, kind, triage)
        VALUES (${shop}, 50, 'Kept', '', 'open', 'someone', 'task', 0)`;
      const triage = yield* IssueTriage;

      assert.isTrue(yield* triage.hasTriageState(shop, 50, false));
      assert.isTrue(yield* triage.hasTriageState(shop, 51, true));
      assert.isFalse(yield* triage.hasTriageState(shop, 51, false));
    }).pipe(Effect.provide(services)),
  );
});
