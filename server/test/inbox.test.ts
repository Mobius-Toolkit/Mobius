import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Octokit } from "@octokit/core";
import { Effect, Layer, Option, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { GitHub, type Repository } from "../src/GitHub.ts";
import { GoNotices } from "../src/GoNotices.ts";
import { Inbox } from "../src/Inbox.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";

const calls = Ref.makeUnsafe<ReadonlyArray<string>>([]);
const issueStates = new Map<number, number>();
const issueGone = new Set<number>();

const fakeFetch = async (url: string | URL | Request) => {
  const pathname = new URL(String(url)).pathname;
  const number = Number(pathname.split("/").at(-1));
  if (issueGone.has(number)) {
    return new Response(JSON.stringify({ message: "Not Found" }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  }
  return new Response(
    JSON.stringify({ number, state: issueStates.get(number) === 1 ? "closed" : "open" }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
};

const repository: Repository = {
  fullName: shop,
  owner: "acme",
  name: "shop",
  defaultBranch: "main",
  cloneUrl: "",
  appId: 1,
  appSlug: "mobius",
  octokit: new Octokit({ request: { fetch: fakeFetch } }),
  token: () => Effect.succeed(""),
  readToken: () => Effect.succeed(""),
};

const record = (call: string) => Ref.update(calls, (all) => [...all, call]);

const services = Inbox.layer.pipe(
  Layer.provide([
    Layer.mock(GitHub)({ repository: () => Effect.succeed(repository) }),
    Layer.mock(GoNotices)({
      publishInbox: (id) => record(`item ${id}`),
      publishMessage: (id) => record(`message ${id}`),
      publishUnread: (key) =>
        record(`unread ${key.organization} ${key.repository}#${key.workstream}`),
      sendLabels: (repo, id) => record(`labels ${repo} ${id}`),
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
  for (const table of ["inbox_items", "chat_messages", "tasks", "outgoing_changes"]) {
    yield* sql.unsafe(`DELETE FROM ${table}`);
  }
  yield* Ref.set(calls, []);
  issueStates.clear();
  issueGone.clear();
});

const newItem = (kind: string, fields: Partial<Parameters<Inbox["Service"]["add"]>[0]> = {}) => ({
  kind,
  organization: "acme",
  repository: shop,
  workstreamRepository: shop,
  workstream: 20,
  issue: 41,
  pullRequest: 0,
  title: "Fix the footer",
  reason: "Because",
  text: "Text",
  link: "https://github.com/acme/shop/issues/41",
  merging: 0,
  questions: "",
  ...fields,
});

const addTask = (
  sql: SqlClient.SqlClient,
  state: string,
  worker: string | null = null,
  workerInput: string | null = null,
) =>
  sql`INSERT INTO tasks (repository, issue, workstream, state, dispatched_at, workstream_repository, worker, worker_input, pull_request)
    VALUES (${shop}, 41, 20, ${state}, '', ${shop}, ${worker}, ${workerInput}, 42)`;

const openKinds = (sql: SqlClient.SqlClient) =>
  sql<{ kind: string }>`SELECT kind FROM inbox_items WHERE dismissed_at IS NULL ORDER BY id`.pipe(
    Effect.map((rows) => rows.map((row) => row.kind)),
  );

const changes = (sql: SqlClient.SqlClient) =>
  sql<{
    field: string;
    text: string | null;
    number: number;
    status: string;
  }>`SELECT field, text, number, status FROM outgoing_changes ORDER BY id`;

describe("the Inbox", () => {
  it.effect("stores an item with the time now and sends it to the listeners", () =>
    Effect.gen(function* () {
      yield* reset;
      const inbox = yield* Inbox;

      const item = yield* inbox.add(newItem("stopped"));

      assert.strictEqual(item.kind, "stopped");
      assert.strictEqual(item.dismissedAt, null);
      assert.strictEqual(item.chatMessage, null);
      assert.deepStrictEqual(yield* Ref.get(calls), [`item ${item.id}`]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("stores the chat message that an item links", () =>
    Effect.gen(function* () {
      yield* reset;
      const inbox = yield* Inbox;

      const item = yield* inbox.add({ ...newItem("lead failed"), chatMessage: 9 });

      assert.strictEqual(item.chatMessage, 9);
    }).pipe(Effect.provide(services)),
  );

  it.effect("adds the chat message of a question before its item and links them", () =>
    Effect.gen(function* () {
      yield* reset;
      const inbox = yield* Inbox;

      const item = yield* inbox.addQuestion(newItem("question"));

      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{
        id: number;
        author: string;
        text: string;
      }>`SELECT id, author, text FROM chat_messages`;
      assert.deepStrictEqual(
        rows.map((row) => [row.author, row.text]),
        [["Question", "Text"]],
      );
      assert.strictEqual(item.chatMessage, rows[0]?.id);
      assert.deepStrictEqual(yield* Ref.get(calls), [
        `item ${item.id}`,
        `message ${item.chatMessage}`,
        "unread acme acme/shop#20",
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("asks: replaces the open questions and adds the comment and the label changes", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const inbox = yield* Inbox;
      const old = yield* inbox.add(newItem("question", { text: "Old?" }));
      yield* Ref.set(calls, []);

      const sent = yield* inbox.ask({
        organization: "acme",
        repository: shop,
        workstreamRepository: shop,
        workstream: 20,
        issue: 41,
        title: "Fix the footer",
        text: "Cents?",
        questions: "",
        link: "https://github.com/acme/shop/issues/41",
        comment: "The comment",
      });

      assert.deepStrictEqual(yield* changes(sql), [
        { field: "question", text: "The comment", number: 41, status: "pending" },
        { field: "state_labels", text: null, number: 41, status: "pending" },
      ]);
      assert.strictEqual(sent.comment, 1);
      assert.strictEqual(sent.labels, 2);
      const open = yield* inbox.openIssueItems(shop, 41, ["question"]);
      assert.deepStrictEqual(
        open.map((item) => [item.text, item.reason, item.chatMessage]),
        [["Cents?", "The Lead asks a question", open[0]?.chatMessage]],
      );
      assert.include(yield* Ref.get(calls), `item ${old.id}`);
    }).pipe(Effect.provide(services)),
  );

  it.effect("asks in one transaction: a failed write leaves no message and no item", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const inbox = yield* Inbox;
      yield* sql.unsafe(
        "CREATE TRIGGER fail_change BEFORE INSERT ON outgoing_changes BEGIN SELECT RAISE(ABORT, 'no'); END",
      );

      const failure = yield* inbox
        .ask({
          organization: "acme",
          repository: shop,
          workstreamRepository: shop,
          workstream: 20,
          issue: 41,
          title: "Fix the footer",
          text: "Cents?",
          questions: "",
          link: "",
          comment: "The comment",
        })
        .pipe(
          Effect.flip,
          Effect.ensuring(sql.unsafe("DROP TRIGGER fail_change").pipe(Effect.orDie)),
        );

      assert.strictEqual(failure._tag, "DatabaseError");
      const rows = yield* sql<{
        n: number;
      }>`SELECT (SELECT count(*) FROM chat_messages) + (SELECT count(*) FROM inbox_items) AS n`;
      assert.strictEqual(rows[0]?.n, 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect("adds the label change when a question or lost item of an issue is dismissed", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const inbox = yield* Inbox;
      const question = yield* inbox.add(newItem("question"));
      const ready = yield* inbox.add(newItem("ready for review"));
      yield* Ref.set(calls, []);

      yield* inbox.dismiss(question.id);
      yield* inbox.dismiss(ready.id);

      assert.deepStrictEqual(yield* Ref.get(calls), [
        `item ${question.id}`,
        "labels acme/shop 1",
        `item ${ready.id}`,
      ]);
      assert.deepStrictEqual(yield* changes(sql), [
        { field: "state_labels", text: null, number: 41, status: "pending" },
      ]);
      assert.deepStrictEqual(yield* openKinds(sql), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("fails to dismiss an item that does not exist", () =>
    Effect.gen(function* () {
      yield* reset;
      const failure = yield* (yield* Inbox).dismiss(99).pipe(Effect.flip);
      assert.strictEqual(failure._tag, "DatabaseError");
    }).pipe(Effect.provide(services)),
  );

  it.effect("withdraws a question: it marks the item and dismisses it", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const inbox = yield* Inbox;
      const item = yield* inbox.add(newItem("question", { issue: 0, repository: "" }));

      yield* inbox.withdrawQuestion(item.id);

      const rows = yield* sql<{
        withdrawn: number;
        dismissed: number;
      }>`SELECT withdrawn, dismissed_at IS NOT NULL AS dismissed FROM inbox_items WHERE id = ${item.id}`;
      assert.deepStrictEqual(rows, [{ withdrawn: 1, dismissed: 1 }]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives the open items of the kinds of an issue and tells about an open question", () =>
    Effect.gen(function* () {
      yield* reset;
      const inbox = yield* Inbox;
      yield* inbox.add(newItem("stopped"));
      yield* inbox.add(newItem("lost", { issue: 42 }));
      assert.strictEqual(yield* inbox.hasOpenQuestion(shop, 41), false);
      yield* inbox.add(newItem("question"));

      assert.strictEqual(yield* inbox.hasOpenQuestion(shop, 41), true);
      assert.deepStrictEqual(
        (yield* inbox.openIssueItems(shop, 41, ["stopped", "question"])).map((item) => item.kind),
        ["stopped", "question"],
      );
      assert.deepStrictEqual(
        (yield* inbox.openOfKind("lost")).map((item) => item.issue),
        [42],
      );

      yield* inbox.dismissIssueItems(shop, 41, ["stopped"]);

      assert.deepStrictEqual(
        (yield* inbox.openIssueItems(shop, 41, ["stopped", "question"])).map((item) => item.kind),
        ["question"],
      );
    }).pipe(Effect.provide(services)),
  );
});

describe("the close of the items of a repository", () => {
  it.effect("keeps a question item while its issue is open and closes it after the close", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const inbox = yield* Inbox;
      yield* inbox.add(newItem("question"));

      yield* inbox.close(shop);
      assert.deepStrictEqual(yield* openKinds(sql), ["question"]);

      issueStates.set(41, 1);
      yield* inbox.close(shop);
      assert.deepStrictEqual(yield* openKinds(sql), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("closes a question item when GitHub gives gone for its issue", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const inbox = yield* Inbox;
      yield* inbox.add(newItem("question"));
      issueGone.add(41);

      yield* inbox.close(shop);

      assert.deepStrictEqual(yield* openKinds(sql), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("keeps a stopped item while its task is in needs_human", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const inbox = yield* Inbox;
      yield* addTask(sql, "needs_human");
      yield* inbox.add(newItem("stopped"));

      yield* inbox.close(shop);

      assert.deepStrictEqual(yield* openKinds(sql), ["stopped"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("closes a stopped item when its task left needs_human or has no live task", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const inbox = yield* Inbox;
      yield* addTask(sql, "working", "implementer", "");
      yield* inbox.add(newItem("stopped"));

      yield* inbox.close(shop);
      assert.deepStrictEqual(yield* openKinds(sql), []);

      yield* sql`DELETE FROM tasks`;
      yield* inbox.add(newItem("stopped"));
      yield* inbox.close(shop);
      assert.deepStrictEqual(yield* openKinds(sql), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("keeps a stopped item while a Judge runs from needs_human", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const inbox = yield* Inbox;
      yield* addTask(sql, "working", "judge", "needs_human");
      yield* inbox.add(newItem("stopped"));

      yield* inbox.close(shop);

      assert.deepStrictEqual(yield* openKinds(sql), ["stopped"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("closes a stopped item after the close of its issue", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const inbox = yield* Inbox;
      yield* addTask(sql, "needs_human");
      yield* inbox.add(newItem("stopped"));
      issueStates.set(41, 1);

      yield* inbox.close(shop);

      assert.deepStrictEqual(yield* openKinds(sql), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("keeps a lost item until its issue has a live task, and closes it then", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const inbox = yield* Inbox;
      yield* inbox.add(newItem("lost"));

      yield* inbox.close(shop);
      assert.deepStrictEqual(yield* openKinds(sql), ["lost"]);

      yield* addTask(sql, "working", "implementer", "");
      yield* inbox.close(shop);
      assert.deepStrictEqual(yield* openKinds(sql), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("closes a lost item after the close of its issue", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const inbox = yield* Inbox;
      yield* inbox.add(newItem("lost"));
      issueStates.set(41, 1);

      yield* inbox.close(shop);

      assert.deepStrictEqual(yield* openKinds(sql), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("keeps a ready for review item after the close of its issue", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const inbox = yield* Inbox;
      yield* addTask(sql, "ready_for_review");
      yield* inbox.add(newItem("ready for review", { pullRequest: 42 }));
      issueStates.set(41, 1);

      yield* inbox.close(shop);

      assert.deepStrictEqual(yield* openKinds(sql), ["ready for review"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("skips the items of another repository", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const inbox = yield* Inbox;
      yield* inbox.add(newItem("question", { repository: "acme/other" }));
      issueStates.set(41, 1);

      yield* inbox.close(shop);

      assert.deepStrictEqual(yield* openKinds(sql), ["question"]);
    }).pipe(Effect.provide(services)),
  );
});

describe("the stopped item of an issue with a question", () => {
  it.effect("opens again when a question was open as the stopped item closed", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const inbox = yield* Inbox;
      yield* addTask(sql, "needs_human");
      const stopped = yield* inbox.add(newItem("stopped"));
      const question = yield* inbox.add(newItem("question"));
      yield* sql`UPDATE inbox_items SET time = '2026-12-01T10:00:00Z' WHERE id = ${stopped.id}`;
      yield* sql`UPDATE inbox_items SET time = '2026-12-01T10:30:00Z' WHERE id = ${question.id}`;
      yield* sql`UPDATE inbox_items SET dismissed_at = '2026-12-01T11:00:00Z' WHERE id IN (${stopped.id}, ${question.id})`;
      yield* Ref.set(calls, []);

      yield* inbox.reopenStoppedItem(question.id);

      assert.deepStrictEqual(yield* openKinds(sql), ["stopped"]);
      assert.deepStrictEqual(yield* Ref.get(calls), [`item ${stopped.id}`]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("stays closed when the question came after the stopped item closed", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const inbox = yield* Inbox;
      yield* addTask(sql, "needs_human");
      const stopped = yield* inbox.add(newItem("stopped"));
      const question = yield* inbox.add(newItem("question"));
      yield* sql`UPDATE inbox_items SET dismissed_at = '2026-12-01T10:00:00Z' WHERE id = ${stopped.id}`;
      yield* sql`UPDATE inbox_items SET time = '2026-12-01T10:30:00Z' WHERE id = ${question.id}`;

      yield* inbox.reopenStoppedItem(question.id);

      assert.deepStrictEqual(yield* openKinds(sql), ["question"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("stays closed when the task is not in needs_human", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const inbox = yield* Inbox;
      yield* addTask(sql, "working");
      const stopped = yield* inbox.add(newItem("stopped"));
      const question = yield* inbox.add(newItem("question"));
      yield* sql`UPDATE inbox_items SET time = '2026-12-01T10:00:00Z' WHERE id = ${stopped.id}`;
      yield* sql`UPDATE inbox_items SET dismissed_at = '2026-12-01T11:00:00Z' WHERE id = ${stopped.id}`;

      yield* inbox.reopenStoppedItem(question.id);

      assert.deepStrictEqual(yield* openKinds(sql), ["question"]);
    }).pipe(Effect.provide(services)),
  );
});

describe("the ready for review items", () => {
  it.effect("give the pull requests in the merging state of a task in ready_for_review", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const inbox = yield* Inbox;
      yield* addTask(sql, "ready_for_review");
      yield* inbox.add(newItem("ready for review", { pullRequest: 42, merging: 1 }));
      yield* inbox.add(newItem("ready for review", { pullRequest: 43, merging: 0 }));

      assert.deepStrictEqual(yield* inbox.mergingPullRequests(shop), [42]);

      yield* sql`UPDATE inbox_items SET dismissed_at = '2026-12-02T00:00:00Z' WHERE pull_request = 42`;
      assert.deepStrictEqual(yield* inbox.mergingPullRequests(shop), [42]);
      assert.deepStrictEqual(
        (yield* inbox.openReadyItems(shop, 41)).map((item) => item.pullRequest),
        [43],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "set merging and the reason on the open items, and end merging on a dismissed item",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        const inbox = yield* Inbox;
        const open = yield* inbox.add(newItem("ready for review", { pullRequest: 42 }));
        const dismissed = yield* inbox.add(
          newItem("ready for review", { pullRequest: 43, merging: 1 }),
        );
        yield* sql`UPDATE inbox_items SET dismissed_at = '2026-12-02T00:00:00Z' WHERE id = ${dismissed.id}`;
        yield* Ref.set(calls, []);

        yield* inbox.setMergeItems(shop, 41, 1, "");
        assert.deepStrictEqual(
          (yield* Effect.all([inbox.get(open.id), inbox.get(dismissed.id)])).map((found) =>
            Option.map(found, (item) => item.merging),
          ),
          [Option.some(1), Option.some(1)],
        );
        assert.deepStrictEqual(yield* Ref.get(calls), [`item ${open.id}`]);

        yield* inbox.setMergeItems(shop, 41, 0, "Autopilot paused");
        const items = yield* sql<{
          id: number;
          merging: number;
          mergeRefusal: string;
        }>`SELECT id, merging, merge_refusal AS mergeRefusal FROM inbox_items ORDER BY id`;
        assert.deepStrictEqual(items, [
          { id: open.id, merging: 0, mergeRefusal: "Autopilot paused" },
          { id: dismissed.id, merging: 0, mergeRefusal: "Autopilot paused" },
        ]);
      }).pipe(Effect.provide(services)),
  );

  it.effect("start the merge of an item one time when two starts run together", () =>
    Effect.gen(function* () {
      yield* reset;
      const inbox = yield* Inbox;
      const item = yield* inbox.add(newItem("ready for review", { pullRequest: 42 }));

      const results = yield* Effect.all(
        [inbox.setMergeItems(shop, 41, 1, "", ""), inbox.setMergeItems(shop, 41, 1, "", "")],
        { concurrency: "unbounded" },
      );

      assert.deepStrictEqual(results.toSorted(), [false, true]);
      assert.deepStrictEqual(
        Option.map(yield* inbox.get(item.id), (found) => found.merging),
        Option.some(1),
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("start no merge when a refusal changed the reason after the read", () =>
    Effect.gen(function* () {
      yield* reset;
      const inbox = yield* Inbox;
      const item = yield* inbox.add(newItem("ready for review", { pullRequest: 42 }));
      yield* inbox.setMergeItems(shop, 41, 0, "No merge");

      assert.strictEqual(yield* inbox.setMergeItems(shop, 41, 1, "", ""), false);
      assert.deepStrictEqual(
        Option.map(yield* inbox.get(item.id), (found) => [found.merging, found.mergeRefusal]),
        Option.some([0, "No merge"]),
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("send the open items of a task to the listeners again, not a dismissed item", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const inbox = yield* Inbox;
      yield* addTask(sql, "ready_for_review");
      const open = yield* inbox.add(newItem("ready for review", { pullRequest: 42 }));
      const dismissed = yield* inbox.add(newItem("ready for review", { pullRequest: 43 }));
      yield* sql`UPDATE inbox_items SET dismissed_at = '2026-12-02T00:00:00Z' WHERE id = ${dismissed.id}`;
      yield* Ref.set(calls, []);
      const [task] = yield* sql<{ id: number }>`SELECT id FROM tasks`;

      yield* inbox.publishReadyItems(task?.id ?? 0);
      yield* inbox.publishItem(dismissed.id);

      assert.deepStrictEqual(yield* Ref.get(calls), [`item ${open.id}`]);
    }).pipe(Effect.provide(services)),
  );
});
