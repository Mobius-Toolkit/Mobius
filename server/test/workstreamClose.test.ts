import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Octokit } from "@octokit/core";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { CopyTree } from "../src/CopyTree.ts";
import { Curators } from "../src/Curators.ts";
import { GitHub, type Repository, UnknownRepository } from "../src/GitHub.ts";
import { DatabaseError } from "../src/api/DatabaseError.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { OutgoingChanges } from "../src/OutgoingChanges.ts";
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
let rowClosed = true;
let gate: Deferred.Deferred<void> | undefined;
let subIssueStates: ReadonlyArray<string> = [];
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
  if (method === "GET" && address.pathname.endsWith("/sub_issues")) {
    return new Response(
      JSON.stringify(subIssueStates.map((state, index) => ({ number: 100 + index, state }))),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (method !== "GET" && failPatch) {
    return new Response("{}", { status: 500, headers: { "content-type": "application/json" } });
  }
  return new Response(
    JSON.stringify(
      method === "GET"
        ? {
            number,
            title: `Issue ${number}`,
            html_url: `https://github.com/acme/shop/pull/${number}`,
            state: states.get(number) ?? "open",
            closed_at: closedAt,
            labels: number === 12 ? [{ name: "mobius:workstream" }] : [],
          }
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
    Layer.mock(CopyTree)({
      closeRow: (_name, _number, stateChange) =>
        Effect.sync(() => {
          calls.push(`row ${stateChange}`);
          return {
            closed: rowClosed,
            recurring: [3],
            changeId: 9,
            creator: 13,
            title: "Loyalty",
          };
        }),
      removeClosedTree: () =>
        Effect.sync(() => {
          calls.push("tree removed");
        }),
    }),
    Layer.mock(Curators)({
      start: (name) =>
        Effect.sync(() => {
          calls.push(`curator ${name}`);
          return { refused: false };
        }),
    }),
    Layer.effect(
      OutgoingChanges,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return OutgoingChanges.of({
          sendNow: (_name, id) =>
            Effect.sync(() => {
              calls.push(`send ${id}`);
            }),
          postCommentOnce: (name, number, text) =>
            sql`INSERT INTO outgoing_changes (integration, repository, number, field, text, status, created_at)
              SELECT 'github', ${name}, ${number}, 'comment', ${text}, 'pending', '2026-10-04T10:00:00Z'
              WHERE NOT EXISTS (
                SELECT 1 FROM outgoing_changes
                WHERE repository = ${name} AND number = ${number} AND field = 'comment' AND text = ${text})`.pipe(
              Effect.mapError((cause) => new DatabaseError({ cause })),
              Effect.asVoid,
            ),
          sendAll: () => Effect.die("unused"),
          sendPending: () => Effect.die("unused"),
          sendIssueCreateNow: () => Effect.die("unused"),
          postComment: () => Effect.die("unused"),
          linkSentApproval: () => Effect.die("unused"),
        });
      }),
    ),
    Layer.mock(GoSocket)({
      publishWorkstreams: Effect.sync(() => {
        calls.push("publish");
      }),
      creatorClosed: (_name, number, creator, title, reason) =>
        Effect.sync(() => {
          calls.push(`creator ${number} ${creator} ${title} ${reason}`);
        }),
      removeRecurringDirs: (ids) =>
        Effect.sync(() => {
          calls.push(`dirs ${ids.join()}`);
        }),
      stopWorkstream: (_name, number) =>
        Effect.sync(() => {
          calls.push(`stop ${number}`);
        }).pipe(Effect.andThen(gate === undefined ? Effect.void : Deferred.await(gate))),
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
  rowClosed = true;
  gate = undefined;
  subIssueStates = [];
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

describe("WorkstreamClose.close", () => {
  it.effect("closes the row, ends the work, removes the tree and starts a Curator", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE workstreams SET close_pending = 1`;
      const close = yield* WorkstreamClose;

      yield* close.close(shop, 12, "completed");

      const wanted = [
        "row true",
        "dirs 3",
        "creator 12 13 Loyalty completed",
        "publish",
        "send 9",
        "stop 12",
        "tree removed",
        `curator ${shop}`,
      ];
      assert.deepStrictEqual(
        calls.filter((call) => wanted.includes(call)),
        [
          "row true",
          "dirs 3",
          "creator 12 13 Loyalty completed",
          "publish",
          "send 9",
          "dirs 3",
          "stop 12",
          "tree removed",
          "publish",
          `curator ${shop}`,
        ],
      );
      const [row] = yield* sql<{
        pending: number;
      }>`SELECT close_pending AS pending FROM workstreams`;
      assert.strictEqual(row?.pending, 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect("stops when the row is already closed and no close failed", () =>
    Effect.gen(function* () {
      yield* reset;
      rowClosed = false;
      const close = yield* WorkstreamClose;

      yield* close.close(shop, 12, "completed");

      assert.deepStrictEqual(calls, ["row true"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("finishes the close of a row that is closed and pending", () =>
    Effect.gen(function* () {
      yield* reset;
      rowClosed = false;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE workstreams SET close_pending = 1`;
      const close = yield* WorkstreamClose;

      yield* close.retryCloses(shop);

      assert.isTrue(calls.includes("tree removed"));
      assert.isTrue(calls.includes(`curator ${shop}`));
      assert.isFalse(calls.includes("send 9"));
      const [row] = yield* sql<{
        pending: number;
      }>`SELECT close_pending AS pending FROM workstreams`;
      assert.strictEqual(row?.pending, 0);
    }).pipe(Effect.provide(services)),
  );
});

describe("WorkstreamClose.complete", () => {
  it.effect("refuses a Workstream with an open sub-issue", () =>
    Effect.gen(function* () {
      yield* reset;
      subIssueStates = ["closed", "open"];
      const close = yield* WorkstreamClose;

      const error = yield* close.complete(shop, 12).pipe(Effect.flip);

      assert.strictEqual(error._tag, "WorkstreamRefused");
      assert.deepStrictEqual(calls, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses a Workstream with no sub-issue that its Lead did not report", () =>
    Effect.gen(function* () {
      yield* reset;
      const close = yield* WorkstreamClose;

      const error = yield* close.complete(shop, 12).pipe(Effect.flip);

      assert.strictEqual(
        error._tag === "WorkstreamRefused" ? error.message : "",
        "The Workstream has no task, and its Lead did not report it as finished.",
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses a Workstream with open todos", () =>
    Effect.gen(function* () {
      yield* reset;
      subIssueStates = ["closed"];
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO inbox_items (kind, organization, repository, workstream_repository, workstream, issue, title, text, link, time, metadata)
        VALUES ('todo', 'acme', ${shop}, ${shop}, 12, 0, 't', 'b', '', '2026-10-04T10:00:00Z', '{}'),
               ('todo', 'acme', ${shop}, ${shop}, 12, 0, 'u', 'b', '', '2026-10-04T10:00:00Z', '{}')`;
      const close = yield* WorkstreamClose;

      const error = yield* close.complete(shop, 12).pipe(Effect.flip);

      assert.strictEqual(
        error._tag === "WorkstreamRefused" ? error.message : "",
        "The Workstream has 2 open todos.",
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("closes the Workstream as completed and shows it again after the close", () =>
    Effect.gen(function* () {
      yield* reset;
      subIssueStates = ["closed"];
      const close = yield* WorkstreamClose;

      const title = yield* close.complete(shop, 12);

      assert.strictEqual(title, "Issue 12");
      assert.isTrue(calls.includes("row true"));
      assert.deepStrictEqual(yield* close.closing, []);
    }).pipe(Effect.provide(services)),
  );
});

describe("WorkstreamClose.closure", () => {
  it.effect("gives the open pull requests, the open tasks and the Workstream last", () =>
    Effect.gen(function* () {
      yield* reset;
      const close = yield* WorkstreamClose;

      const items = yield* close.closure(shop, 12);

      assert.deepStrictEqual(
        items.map((item) => [item.pullRequest, item.repository, item.number, item.title]),
        [
          [true, shop, 50, "Issue 50"],
          [false, shop, 41, "A"],
          [false, "acme/lib", 46, "E"],
          [false, shop, 44, "D"],
          [false, shop, 12, "Loyalty"],
        ],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses a Workstream that is not open", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE workstreams SET state = 'closed'`;
      const close = yield* WorkstreamClose;

      const error = yield* close.closure(shop, 12).pipe(Effect.flip);

      assert.strictEqual(error._tag, "WorkstreamRefused");
    }).pipe(Effect.provide(services)),
  );
});

describe("WorkstreamClose.closeWontDo", () => {
  it.effect("comments on and closes each open item, and the Workstream issue last", () =>
    Effect.gen(function* () {
      yield* reset;
      const close = yield* WorkstreamClose;

      const title = yield* close.closeWontDo(shop, 12);

      assert.strictEqual(title, "Issue 12");
      assert.deepStrictEqual(
        requests.filter((request) => request.startsWith("PATCH")).slice(0, 5),
        [
          'PATCH /repos/acme/shop/pulls/50 {"state":"closed"}',
          'PATCH /repos/acme/shop/issues/41 {"state":"closed","state_reason":"not_planned"}',
          'PATCH /repos/acme/lib/issues/46 {"state":"closed","state_reason":"not_planned"}',
          'PATCH /repos/acme/shop/issues/44 {"state":"closed","state_reason":"not_planned"}',
          'PATCH /repos/acme/shop/issues/12 {"state":"closed","state_reason":"not_planned"}',
        ],
      );
      assert.strictEqual((yield* comments)[0]?.text, 'The Workstream #12 closed as "won\'t do".');
      assert.isTrue(calls.includes("row false"));
      assert.deepStrictEqual(yield* close.closing, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("shows the Workstream again after a failed close", () =>
    Effect.gen(function* () {
      yield* reset;
      failPatch = true;
      const close = yield* WorkstreamClose;

      const error = yield* close.closeWontDo(shop, 12).pipe(Effect.flip);

      assert.strictEqual(error._tag, "GitHubError");
      assert.deepStrictEqual(yield* close.closing, []);
    }).pipe(Effect.provide(services)),
  );
});

describe("WorkstreamClose retry and running close", () => {
  it.effect("stops the work and finishes on a retry after a failed GitHub close", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE workstreams SET close_pending = 1`;
      failPatch = true;
      const close = yield* WorkstreamClose;

      const error = yield* close.close(shop, 12, "completed").pipe(Effect.flip);

      assert.strictEqual(error._tag, "GitHubError");
      assert.isTrue(calls.includes("stop 12"));
      assert.isFalse(calls.includes("tree removed"));
      const [pending] = yield* sql<{
        pending: number;
      }>`SELECT close_pending AS pending FROM workstreams`;
      assert.strictEqual(pending?.pending, 1);

      failPatch = false;
      rowClosed = false;
      yield* close.retryCloses(shop);

      assert.isTrue(calls.includes("tree removed"));
      const [after] = yield* sql<{
        pending: number;
      }>`SELECT close_pending AS pending FROM workstreams`;
      assert.strictEqual(after?.pending, 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect("leaves an own write for the Workstream issue and stops the Lead", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const close = yield* WorkstreamClose;

      yield* close.closeWontDo(shop, 12);

      assert.isTrue(calls.includes("stop 12"));
      const writes = yield* sql<{ number: number }>`
        SELECT number FROM own_writes WHERE repository = ${shop} AND number = 12`;
      assert.strictEqual(writes.length, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("hides the Workstream while the close runs and ends when the request is canceled", () =>
    Effect.gen(function* () {
      yield* reset;
      gate = yield* Deferred.make<void>();
      const close = yield* WorkstreamClose;

      const fiber = yield* Effect.forkChild(close.closeWontDo(shop, 12));
      while ((yield* close.closing).length === 0) {
        yield* Effect.yieldNow;
      }
      assert.deepStrictEqual(yield* close.closing, [{ repository: shop, number: 12 }]);

      const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber));
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(interrupting);

      assert.isTrue(calls.includes("row false"));
      assert.isTrue(calls.includes("tree removed"));
      assert.deepStrictEqual(yield* close.closing, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("lists an open Project in the closure", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO issues (id, repository, number, title, body, state, author, workstream, parent, kind)
        VALUES (47, ${shop}, 47, 'Plan', '', 'open', 'alice', 1, NULL, 'project')`;
      const close = yield* WorkstreamClose;

      const items = yield* close.closure(shop, 12);

      assert.isTrue(items.some((item) => item.number === 47));
    }).pipe(Effect.provide(services)),
  );
});
