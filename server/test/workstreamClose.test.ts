import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Octokit } from "@octokit/core";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { GitHub, type Repository, UnknownRepository } from "../src/GitHub.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { IncomingEvents } from "../src/IncomingEvents.ts";
import { Inbox } from "../src/Inbox.ts";
import { IssueStarts } from "../src/IssueStarts.ts";
import { TreeCheck } from "../src/TreeCheck.ts";
import { Trust } from "../src/Trust.ts";
import { WorkstreamClose } from "../src/WorkstreamClose.ts";
import { Workstreams } from "../src/Workstreams.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";

const requests: Array<string> = [];
const calls: Array<string> = [];
const states = new Map<number, string>();
let closedAt: string | null = null;
let failPatch = false;
let added: ReadonlyArray<{
  repository: string;
  number: number;
  actor: string;
  createdAt: string;
  byApp: boolean;
}> = [];

const fakeFetch = async (url: string | URL | Request, init?: RequestInit) => {
  const address = new URL(String(url));
  const method = init?.method ?? "GET";
  requests.push(`${method} ${address.pathname} ${String(init?.body ?? "")}`);
  const number = Number(address.pathname.split("/").at(-1));
  if (method !== "GET" && failPatch) {
    return new Response("{}", { status: 500, headers: { "content-type": "application/json" } });
  }
  return new Response(
    JSON.stringify(
      method === "GET"
        ? { number, state: states.get(number) ?? "open", closed_at: closedAt, labels: [] }
        : {},
    ),
    { status: 200, headers: { "content-type": "application/json" } },
  );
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

const readable = [shop, "acme/lib"];

const services = WorkstreamClose.layer.pipe(
  Layer.provide([
    Layer.mock(GitHub)({
      repository: (fullName) =>
        readable.includes(fullName)
          ? Effect.succeed(repository(fullName))
          : Effect.fail(new UnknownRepository({ fullName })),
    }),
    Layer.mock(GoSocket)({
      sendOutgoing: (_name, id) =>
        Effect.sync(() => {
          calls.push(`send ${id}`);
        }),
      removeRecurringDirs: (ids) =>
        Effect.sync(() => {
          calls.push(`dirs ${ids.join()}`);
        }),
      stopWorkstream: (_name, number) =>
        Effect.sync(() => {
          calls.push(`stop ${number}`);
        }),
      setCopiedIssueState: (_name, number, state) =>
        Effect.sync(() => {
          calls.push(`state ${number} ${state}`);
          return 1;
        }),
    }),
    Layer.mock(Inbox)({
      dismissIssueItems: (_name, number, kinds) =>
        Effect.sync(() => {
          calls.push(`dismiss ${number} ${kinds.join()}`);
        }),
    }),
    Layer.mock(IssueStarts)({
      clearStart: (_name, number) =>
        Effect.sync(() => {
          calls.push(`clear ${number}`);
        }),
    }),
    Layer.mock(TreeCheck)({
      addedSubIssues: (_name, _workstream, _from, parent) =>
        Effect.succeed(parent === 12 ? added : []),
    }),
    Layer.succeed(Trust)(
      Trust.of({
        trustedAuthor: () => false,
        trustedUser: (login: string) => login === "alice",
        trustedAuthors: () => [],
      }),
    ),
    Layer.mock(Workstreams)({
      setLevel: (_name, number, level) =>
        Effect.sync(() => {
          calls.push(`level ${number} ${level}`);
          return { found: true, changed: true };
        }),
    }),
    IncomingEvents.layer,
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
  yield* sql`DELETE FROM own_writes`;
  yield* sql`DELETE FROM outgoing_changes`;
  yield* sql`DELETE FROM recurring_task_runs`;
  yield* sql`DELETE FROM recurring_tasks`;
  yield* sql`DELETE FROM tasks`;
  yield* sql`DELETE FROM issues`;
  yield* sql`DELETE FROM workstreams`;
  yield* sql`INSERT INTO workstreams (id, repository, number, state, title)
    VALUES (1, ${shop}, 12, 'open', 'Loyalty')`;
  yield* sql`INSERT INTO issues (id, repository, number, title, body, state, author, workstream, parent)
    VALUES (41, ${shop}, 41, 'A', '', 'open', 'alice', 1, NULL),
           (42, ${shop}, 42, 'B', '', 'closed', 'alice', 1, NULL),
           (43, 'other/x', 43, 'C', '', 'open', 'alice', 1, NULL),
           (44, ${shop}, 44, 'D', '', 'open', 'alice', 1, 43),
           (45, 'acme/lib', 46, 'E', '', 'open', 'alice', 1, 41)`;
  yield* sql`INSERT INTO tasks (repository, workstream_repository, issue, workstream, state, dispatched_at, pull_request)
    VALUES (${shop}, ${shop}, 41, 12, 'working', '2026-10-04T10:00:00Z', 50)`;
  yield* sql`INSERT INTO recurring_tasks (id, repository, workstream, cron, text, checked_at)
    VALUES (3, ${shop}, 12, '@daily', 'Look', '2026-10-04T10:00:00Z'),
           (4, ${shop}, 13, '@daily', 'Other', '2026-10-04T10:00:00Z')`;
  yield* sql`INSERT INTO recurring_task_runs (recurring_task, time, result, reason)
    VALUES (3, '2026-10-04T10:00:00Z', 'started', ''), (4, '2026-10-04T10:00:00Z', 'started', '')`;
  requests.length = 0;
  calls.length = 0;
  states.clear();
  closedAt = null;
  failPatch = false;
  added = [];
});

const comments = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ number: number; text: string }>`
    SELECT number, text FROM outgoing_changes WHERE field = 'comment' ORDER BY id`;
});

const labelChanges = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return (yield* sql<{ number: number }>`
    SELECT number FROM outgoing_changes WHERE field = 'state_labels' ORDER BY id`).map(
    (row) => row.number,
  );
});

describe("WorkstreamClose.closeWorkstream", () => {
  it.effect("ends the work, closes the pull request and the open issues below, and comments", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const close = yield* WorkstreamClose;

      yield* close.closeWorkstream(shop, 12);

      assert.deepStrictEqual(
        calls.filter((call) => !call.startsWith("send ")),
        [
          "dirs 3",
          "stop 12",
          "level 12 off",
          "dismiss 12 question,stopped,lost,ready for review,Lead failed",
          "dismiss 41 question,stopped,lost,ready for review,Lead failed",
          "clear 41",
          "state 41 closed",
          "dismiss 46 question,stopped,lost,ready for review,Lead failed",
          "clear 46",
          "state 46 closed",
          "dismiss 42 question,stopped,lost,ready for review,Lead failed",
          "clear 42",
        ],
      );
      assert.deepStrictEqual(
        requests.filter((request) => !request.startsWith("GET")),
        [
          'PATCH /repos/acme/shop/pulls/50 {"state":"closed"}',
          'PATCH /repos/acme/shop/issues/41 {"state":"closed","state_reason":"not_planned"}',
          'PATCH /repos/acme/lib/issues/46 {"state":"closed","state_reason":"not_planned"}',
        ],
      );
      assert.deepStrictEqual(yield* comments, [
        { number: 50, text: "Workstream closed" },
        { number: 41, text: "Workstream closed" },
        { number: 46, text: "Workstream closed" },
      ]);
      assert.deepStrictEqual(yield* labelChanges, [12, 41, 46, 42]);
      const recurring = yield* sql<{ id: number }>`SELECT id FROM recurring_tasks`;
      assert.deepStrictEqual(
        recurring.map((task) => task.id),
        [4],
      );
      const runs = yield* sql<{ recurringTask: number }>`
        SELECT recurring_task AS recurringTask FROM recurring_task_runs`;
      assert.deepStrictEqual(
        runs.map((run) => run.recurringTask),
        [4],
      );
      const writes = yield* sql<{ repository: string; number: number }>`
        SELECT repository, number FROM own_writes ORDER BY id`;
      assert.deepStrictEqual(writes, [
        { repository: shop, number: 41 },
        { repository: "acme/lib", number: 46 },
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("writes no second comment when it runs again", () =>
    Effect.gen(function* () {
      yield* reset;
      const close = yield* WorkstreamClose;

      yield* close.closeWorkstream(shop, 12);
      yield* close.closeWorkstream(shop, 12);

      assert.deepStrictEqual(
        (yield* comments).map((comment) => comment.number),
        [50, 41, 46],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("closes no issue that is closed on GitHub", () =>
    Effect.gen(function* () {
      yield* reset;
      states.set(41, "closed");
      states.set(50, "closed");
      const close = yield* WorkstreamClose;

      yield* close.closeWorkstream(shop, 12);

      assert.deepStrictEqual(
        requests.filter((request) => request.startsWith("PATCH")),
        ['PATCH /repos/acme/lib/issues/46 {"state":"closed","state_reason":"not_planned"}'],
      );
    }).pipe(Effect.provide(services)),
  );
});

describe("WorkstreamClose.closeTreeIssue", () => {
  it.effect("deletes the own write and the copied row stays when GitHub fails", () =>
    Effect.gen(function* () {
      yield* reset;
      failPatch = true;
      const sql = yield* SqlClient.SqlClient;
      const close = yield* WorkstreamClose;

      const error = yield* close.closeTreeIssue(shop, 41, "completed").pipe(Effect.flip);

      assert.strictEqual(error._tag, "GitHubError");
      assert.strictEqual((yield* sql`SELECT id FROM own_writes`).length, 0);
      assert.deepStrictEqual(calls, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("closes the issue with the reason as an own write and sets the copied row", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const close = yield* WorkstreamClose;

      yield* close.closeTreeIssue(shop, 41, "completed");

      assert.deepStrictEqual(
        requests.filter((request) => request.startsWith("PATCH")),
        ['PATCH /repos/acme/shop/issues/41 {"state":"closed","state_reason":"completed"}'],
      );
      assert.strictEqual((yield* sql`SELECT id FROM own_writes`).length, 1);
      assert.deepStrictEqual(calls, ["state 41 closed"]);
    }).pipe(Effect.provide(services)),
  );
});

describe("WorkstreamClose.closeUncopiedSubIssues", () => {
  it.effect(
    "closes only the sub-issues that a trusted actor or the App added before the close",
    () =>
      Effect.gen(function* () {
        yield* reset;
        closedAt = "2026-10-05T00:00:00Z";
        added = [
          {
            repository: shop,
            number: 60,
            actor: "alice",
            createdAt: "2026-10-04T00:00:00Z",
            byApp: false,
          },
          {
            repository: shop,
            number: 61,
            actor: "mallory",
            createdAt: "2026-10-04T00:00:00Z",
            byApp: false,
          },
          {
            repository: shop,
            number: 62,
            actor: "alice",
            createdAt: "2026-10-05T00:00:00Z",
            byApp: false,
          },
          {
            repository: shop,
            number: 63,
            actor: "mobius[bot]",
            createdAt: "2026-10-04T00:00:00Z",
            byApp: true,
          },
          {
            repository: "other/x",
            number: 64,
            actor: "alice",
            createdAt: "2026-10-04T00:00:00Z",
            byApp: false,
          },
        ];
        const close = yield* WorkstreamClose;

        yield* close.closeUncopiedSubIssues(shop, 12);

        const patched = requests.filter((request) => request.startsWith("PATCH"));
        assert.strictEqual(patched.length, 2);
        assert.isTrue(patched[0]?.includes("/issues/60 "));
        assert.isTrue(patched[1]?.includes("/issues/63 "));
      }).pipe(Effect.provide(services)),
  );
});
