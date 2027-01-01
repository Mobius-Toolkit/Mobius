import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { Octokit } from "@octokit/core";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { AcpRunner } from "../src/AcpRunner.ts";
import { Drain } from "../src/Drain.ts";
import { GitHub, type Repository } from "../src/GitHub.ts";
import { GoTriagers } from "../src/GoTriagers.ts";
import { McpHost } from "../src/McpHost.ts";
import { Session } from "../src/Session.ts";
import { SessionBinding } from "../src/SessionBinding.ts";
import { SessionEnd } from "../src/SessionEnd.ts";
import { SessionHolds } from "../src/SessionHolds.ts";
import { SessionOpen } from "../src/SessionOpen.ts";
import { SessionReplies } from "../src/SessionReplies.ts";
import { Steps } from "../src/Steps.ts";
import { Triagers } from "../src/Triagers.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";

interface FakeIssue {
  readonly state: string;
  readonly labels: ReadonlyArray<string>;
}

const issues = new Map<number, FakeIssue>();
const reads: Array<number> = [];
let draining = false;

const jsonResponse = (body: object, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const fakeFetch = async (url: string | URL | Request) => {
  const single = /\/issues\/(\d+)$/.exec(new URL(String(url)).pathname);
  const number = single === null ? 0 : Number(single[1]);
  const found = issues.get(number);
  if (found === undefined) {
    return jsonResponse({ message: "Not Found" }, 404);
  }
  reads.push(number);
  return jsonResponse({
    id: 1000 + number,
    number,
    title: `Issue ${number}`,
    body: "",
    state: found.state,
    user: { login: "mallory" },
    labels: found.labels.map((name) => ({ name })),
  });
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

const services = Triagers.layer.pipe(
  Layer.provide([
    Layer.mock(GitHub)({ repository: (fullName) => Effect.succeed(repository(fullName)) }),
    Layer.mock(Drain)({
      draining: Effect.sync(() => draining),
      tryTrack: () => Effect.succeed(false),
    }),
    Layer.mock(AcpRunner)({}),
    Layer.mock(McpHost)({}),
    Layer.mock(Session)({}),
    Layer.mock(SessionBinding)({}),
    Layer.mock(SessionEnd)({}),
    Layer.mock(SessionHolds)({}),
    Layer.mock(SessionOpen)({}),
    Layer.mock(SessionReplies)({}),
    Layer.mock(Steps)({}),
    Layer.mock(GoTriagers)({}),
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
  for (const table of ["triager_turns", "outgoing_changes", "issues"]) {
    yield* sql.unsafe(`DELETE FROM ${table}`);
  }
  issues.clear();
  draining = false;
  reads.length = 0;
});

const addIssue = (
  sql: SqlClient.SqlClient,
  number: number,
  options: { readonly triage: boolean; readonly workstream: number | null },
) =>
  sql`INSERT INTO issues (repository, number, title, body, state, author, kind, triage, workstream)
      VALUES (${shop}, ${number}, 'Issue', '', 'open', 'mallory', 'task', ${options.triage ? 1 : 0}, ${options.workstream})`;

const turns = (sql: SqlClient.SqlClient) =>
  sql<{
    issue: number;
  }>`SELECT issue FROM triager_turns WHERE repository = ${shop} ORDER BY issue`.pipe(
    Effect.map((rows) => rows.map((row) => row.issue)),
  );

describe("triaging", () => {
  it.effect(
    "is true for an open issue that is no bucket and has the triage state and no Workstream",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        const triagers = yield* Triagers;
        yield* addIssue(sql, 1, { triage: true, workstream: null });
        yield* addIssue(sql, 2, { triage: false, workstream: null });
        yield* addIssue(sql, 3, { triage: true, workstream: 12 });
        const check = (number: number, state: string, labels: ReadonlyArray<string>) =>
          triagers.triaging({ repository: shop, number, state, labels });

        assert.isTrue(yield* check(1, "open", ["bug"]));
        assert.isFalse(yield* check(1, "closed", []));
        assert.isFalse(yield* check(1, "open", ["mobius:bucket"]));
        assert.isFalse(yield* check(2, "open", []));
        assert.isFalse(yield* check(3, "open", []));
        assert.isFalse(yield* check(4, "open", []));
      }).pipe(Effect.provide(services)),
  );
});

describe("startHeld", () => {
  it.effect(
    "ends the turn of an issue that is not in the triage, and keeps the turn of the others",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        const triagers = yield* Triagers;
        yield* addIssue(sql, 1, { triage: true, workstream: null });
        yield* addIssue(sql, 2, { triage: true, workstream: null });
        yield* addIssue(sql, 3, { triage: false, workstream: null });
        issues.set(1, { state: "open", labels: [] });
        issues.set(2, { state: "closed", labels: [] });
        issues.set(3, { state: "open", labels: [] });
        yield* Effect.forEach([1, 2, 3], (number) => triagers.addTurn(shop, number));

        yield* triagers.startHeld(shop);

        assert.deepStrictEqual(yield* turns(sql), [1]);
      }).pipe(Effect.provide(services)),
  );

  it.effect(
    "keeps the turn of an issue with a pending outgoing change, and reads no issue of it",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        const triagers = yield* Triagers;
        issues.set(4, { state: "closed", labels: [] });
        yield* triagers.addTurn(shop, 4);
        yield* sql`INSERT INTO outgoing_changes (integration, repository, number, field, status, created_at)
                 VALUES ('github', ${shop}, 4, 'comment', 'pending', '2026-10-05T00:00:00Z')`;

        yield* triagers.startHeld(shop);

        assert.deepStrictEqual(yield* turns(sql), [4]);
        assert.deepStrictEqual(reads, []);
      }).pipe(Effect.provide(services)),
  );

  it.effect("starts and ends no turn while the drain is on", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const triagers = yield* Triagers;
      issues.set(5, { state: "closed", labels: [] });
      yield* triagers.addTurn(shop, 5);
      draining = true;

      yield* triagers.startHeld(shop);

      assert.deepStrictEqual(yield* turns(sql), [5]);
      assert.deepStrictEqual(reads, []);
    }).pipe(Effect.provide(services)),
  );
});

describe("restart", () => {
  it.effect("keeps the turn, and starts no run while the drain holds the start", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const triagers = yield* Triagers;

      yield* triagers.restart(shop, 6);

      assert.deepStrictEqual(yield* turns(sql), [6]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("stop ends the turn", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const triagers = yield* Triagers;
      yield* triagers.addTurn(shop, 7);

      yield* triagers.stop(shop, 7);

      assert.deepStrictEqual(yield* turns(sql), []);
    }).pipe(Effect.provide(services)),
  );
});
