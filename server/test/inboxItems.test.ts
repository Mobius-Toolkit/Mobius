import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Octokit } from "@octokit/core";
import { Effect, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { InboxNotFound, InboxRefused, type PendingAction } from "../src/api/Inbox.ts";
import { DeploymentTodos } from "../src/DeploymentTodos.ts";
import { GitHub, GitHubError, type Repository } from "../src/GitHub.ts";
import { GoNotices } from "../src/GoNotices.ts";
import { type ChatRecord, GoSocket, GoSocketError } from "../src/GoSocket.ts";
import { Inbox } from "../src/Inbox.ts";
import { InboxItems } from "../src/InboxItems.ts";
import { MissingWorkstreams } from "../src/MissingWorkstreams.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";

const records = Ref.makeUnsafe<ReadonlyArray<typeof ChatRecord.Type>>([]);
const missingDismissals = Ref.makeUnsafe<ReadonlyArray<string>>([]);
const todoDismissals = Ref.makeUnsafe<ReadonlyArray<number>>([]);
const queue = new Map<number, { place: number | null; size: number }>();
const actions = new Map<number, typeof PendingAction.Type>();
const mandatoryTodos = new Set<string>();
const refusedTodo = { value: "" };
const copies = Ref.makeUnsafe<ReadonlyArray<number>>([]);
const copyOutcome = { value: "sent" as "sent" | "closed" | "sealed" };

const pullState = { state: "open", failApproval: false };
const merges = Ref.makeUnsafe<ReadonlyArray<string>>([]);
const tokenError = { value: "" };
const blockingTodos = { value: new Array<number>() };
const polls = { count: 0 };

const fakeFetch = async () =>
  new Response(
    JSON.stringify({ number: 9, title: "Fix", state: pullState.state, head: { sha: "abc" } }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

const repository: Repository = {
  fullName: shop,
  owner: "acme",
  name: "shop",
  defaultBranch: "main",
  cloneUrl: "",
  appId: 3,
  appSlug: "mobius",
  octokit: new Octokit({ request: { fetch: fakeFetch } }),
  token: () => Effect.succeed(""),
  readToken: () => Effect.succeed(""),
};

const action: typeof PendingAction.Type = {
  id: 7,
  role: "lead",
  tool: "create_workstream",
  arguments: [{ name: "title", value: "Launch", labels: [] }],
  state: "pending",
  error: "",
  result: "",
  message: "",
  time: "2026-12-01T10:00:00Z",
  oldTitle: "",
  oldBrief: "",
  oldRecurringText: "",
  oldRecurringCron: "",
  decidedAt: null,
  sender: { repository: shop, number: 20, title: "Launch" },
};

const services = InboxItems.layer.pipe(
  Layer.provideMerge(Inbox.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      Layer.mock(DeploymentTodos)({
        blockingItems: () => Effect.succeed(blockingTodos.value),
        blockingOfItem: (item) => Effect.succeed(item.kind === "ready for review" ? [31, 32] : []),
        marks: (todo) =>
          Effect.succeed({
            mandatory: mandatoryTodos.has(todo.name),
            afterMerge: todo.afterMerge === 1,
            text: "",
          }),
        dismissTodo: (id) =>
          Ref.update(todoDismissals, (all) => [...all, id]).pipe(
            Effect.as(
              refusedTodo.value === ""
                ? { status: "ok" as const, refused: "" }
                : { status: "refused" as const, refused: refusedTodo.value },
            ),
          ),
        itemObject: (item) =>
          Effect.succeed(
            item.issue === 0
              ? { name: "", links: [] }
              : {
                  name: item.pullRequest === 0 ? `#${item.issue} Fix the footer` : "PR #9 Fix",
                  links: [
                    {
                      text: "linked",
                      kind: "task",
                      repository: item.repository,
                      number: item.issue,
                      name: "",
                    },
                  ],
                },
          ),
      }),
      Layer.mock(MissingWorkstreams)({
        dismissed: (organization, kind) =>
          Ref.update(missingDismissals, (all) => [...all, `${organization} ${kind}`]),
      }),
      Layer.mock(GoNotices)({
        publishInbox: () => Effect.void,
        mergeQueuePlace: (id) => Effect.succeed(queue.get(id) ?? { place: null, size: 0 }),
        actionOfItem: (id) => Effect.succeed(actions.get(id) ?? null),
        userToken: (appId) =>
          tokenError.value === ""
            ? Effect.succeed(`token of ${appId}`)
            : Effect.fail(new GoSocketError({ message: tokenError.value })),
        withMergeLock: (request) =>
          Ref.update(merges, (all) => [
            ...all,
            `lock ${request.repository}#${request.issue}:${request.merging}:${request.reason}`,
          ]),
        sendAgainCopy: (message) =>
          Ref.update(copies, (all) => [...all, message]).pipe(Effect.as(copyOutcome.value)),
      }),
      Layer.mock(GoSocket)({
        record: (request) => Ref.update(records, (all) => [...all, request]),
        wakePoll: Effect.sync(() => {
          polls.count += 1;
        }),
      }),
      Layer.mock(GitHub)({
        repository: () => Effect.succeed(repository),
        approveAsOwner: (token, _repository, number, commit) =>
          pullState.failApproval
            ? Effect.fail(new GitHubError({ cause: "refused" }))
            : Ref.update(merges, (all) => [...all, `approve ${token} #${number} ${commit}`]),
      }),
    ),
  ),
  Layer.provideMerge(
    Layer.unwrap(
      testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
    ),
  ),
  Layer.provideMerge(BunServices.layer),
);

const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const table of ["deployment_todos", "inbox_items", "tasks"]) {
    yield* sql.unsafe(`DELETE FROM ${table}`);
  }
  yield* Ref.set(records, []);
  yield* Ref.set(missingDismissals, []);
  yield* Ref.set(todoDismissals, []);
  yield* Ref.set(copies, []);
  copyOutcome.value = "sent";
  yield* Ref.set(merges, []);
  pullState.state = "open";
  pullState.failApproval = false;
  tokenError.value = "";
  blockingTodos.value = [];
  polls.count = 0;
  queue.clear();
  actions.clear();
  mandatoryTodos.clear();
  refusedTodo.value = "";
});

const addItem = (
  sql: SqlClient.SqlClient,
  fields: {
    readonly id: number;
    readonly kind: string;
    readonly title?: string;
    readonly text?: string;
    readonly issue?: number;
    readonly pullRequest?: number;
    readonly questions?: string;
    readonly dismissedAt?: string | null;
    readonly organization?: string;
    readonly chatMessage?: number | null;
  },
) =>
  sql`INSERT INTO inbox_items (id, kind, organization, repository, workstream_repository, workstream, issue,
      title, reason, text, link, pull_request, questions, time, dismissed_at, chat_message)
    VALUES (${fields.id}, ${fields.kind}, ${fields.organization ?? "acme"}, ${shop}, ${shop}, 20,
      ${fields.issue ?? 41}, ${fields.title ?? "Fix the footer"}, 'Because', ${fields.text ?? "Text"},
      'https://github.com/acme/shop/issues/41', ${fields.pullRequest ?? 0}, ${fields.questions ?? ""},
      '2026-12-01T10:00:00Z', ${fields.dismissedAt ?? null}, ${fields.chatMessage ?? null})`;

const chat = { organization: "acme", repository: shop, workstream: 20 };

describe("the Inbox list", () => {
  it.effect("gives the open items oldest first and leaves out a dismissed item", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 2, kind: "stopped" });
      yield* addItem(sql, { id: 1, kind: "lost", dismissedAt: "2026-12-02T00:00:00Z" });
      yield* addItem(sql, { id: 3, kind: "full disk", issue: 0 });

      const items = yield* (yield* InboxItems).list;

      assert.deepStrictEqual(
        items.map((item) => item.id),
        [2, 3],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("formats a question item with its questions and the blank fields", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, {
        id: 1,
        kind: "question",
        questions: JSON.stringify([
          { text: "Which?", multiple: true, options: [{ title: "A", details: "Plain" }] },
        ]),
      });

      const item = yield* (yield* InboxItems).format(1);

      assert.deepStrictEqual(item, {
        id: 1,
        kind: "question",
        organization: "acme",
        repository: shop,
        workstreamRepository: shop,
        workstream: 20,
        issue: 41,
        title: "Fix the footer",
        reason: "Because",
        text: "Text",
        link: "https://github.com/acme/shop/issues/41",
        pullRequest: 0,
        pullRequestUrl: "",
        reportUrl: "",
        time: "2026-12-01T10:00:00Z",
        dismissedAt: null,
        merging: false,
        mergeRefusal: "",
        questions: [
          { text: "Which?", multiple: true, options: [{ title: "A", details: "Plain" }] },
        ],
        answer: "",
        withdrawn: false,
        action: null,
        todo: null,
        blockingTodos: [],
        mergeQueuePlace: null,
        mergeQueueSize: 0,
      });
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "gives a ready for review item its pull request URL, its todos and its queue place",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        yield* addItem(sql, { id: 5, kind: "ready for review", pullRequest: 9 });
        queue.set(5, { place: 2, size: 3 });

        const item = yield* (yield* InboxItems).format(5);

        assert.strictEqual(item.pullRequestUrl, "https://github.com/acme/shop/pull/9");
        assert.deepStrictEqual(item.blockingTodos, [31, 32]);
        assert.strictEqual(item.mergeQueuePlace, 2);
        assert.strictEqual(item.mergeQueueSize, 3);
      }).pipe(Effect.provide(services)),
  );

  it.effect("gives an approval item the action that Go formats", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 6, kind: "approval", issue: 0 });
      yield* addItem(sql, { id: 7, kind: "approval", issue: 0 });
      actions.set(6, action);

      const items = yield* (yield* InboxItems).list;

      assert.deepStrictEqual(
        items.map((item) => item.action),
        [action, null],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives a todo item its need with the marks of the need list", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 8, kind: "todo", title: "API_KEY", pullRequest: 9 });
      yield* addItem(sql, { id: 9, kind: "todo", title: "TOKEN", pullRequest: 9 });
      yield* sql`INSERT INTO deployment_todos (task, inbox_item, kind, name, path, line, reason, mandatory, note, after_merge)
        VALUES (1, 8, 'secret', 'API_KEY', 'a.go', 3, 'why', 0, 'A note', 1),
               (1, 9, 'secret', 'TOKEN', 'b.go', 4, 'why', 0, '', 0)`;
      mandatoryTodos.add("TOKEN");

      const [optional, mandatory] = yield* (yield* InboxItems).list;

      assert.deepStrictEqual(optional?.todo, {
        kind: "secret",
        name: "API_KEY",
        path: "a.go",
        line: 3,
        reason: "why",
        mandatory: false,
        note: "A note",
        dismissable: true,
        afterMerge: true,
      });
      assert.strictEqual(mandatory?.todo?.mandatory, true);
      assert.strictEqual(mandatory?.todo?.dismissable, false);
    }).pipe(Effect.provide(services)),
  );

  it.effect("keeps the time of an item in the format that the Rust version wrote", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, {
        id: 1,
        kind: "stopped",
        dismissedAt: "2026-10-04T10:00:02.123456789Z",
      });
      yield* sql`UPDATE inbox_items SET time = '2026-10-04T10:00:01.5Z' WHERE id = 1`;

      const item = yield* (yield* InboxItems).format(1);

      assert.strictEqual(item.time, "2026-10-04T10:00:01.5Z");
      assert.strictEqual(item.dismissedAt, "2026-10-04T10:00:02.123456789Z");
    }).pipe(Effect.provide(services)),
  );

  it.effect("fails to format an item that does not exist", () =>
    Effect.gen(function* () {
      yield* reset;

      const error = yield* Effect.flip((yield* InboxItems).format(99));

      assert.strictEqual(error._tag, "DatabaseError");
    }).pipe(Effect.provide(services)),
  );
});

describe("the dismiss of the Owner", () => {
  it.effect("dismisses an item and gives the Record with the name of its issue", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 1, kind: "stopped", title: "Other title" });
      yield* addItem(sql, { id: 2, kind: "full disk", title: "Fix the footer" });

      const items = yield* InboxItems;
      const first = yield* items.dismissByOwner(1);
      const second = yield* items.dismissByOwner(2);

      assert.strictEqual(first, 'You dismissed "Other title" of #41 Fix the footer.');
      assert.strictEqual(second, "You dismissed #41 Fix the footer.");
      const [row] = yield* sql<{ dismissedAt: string | null }>`
        SELECT dismissed_at AS dismissedAt FROM inbox_items WHERE id = 1`;
      assert.isNotNull(row?.dismissedAt);
      const recorded = yield* Ref.get(records);
      assert.deepStrictEqual(
        recorded.map((record) => [record.text, record.chats]),
        [
          [first, [chat]],
          [second, [chat]],
        ],
      );
      assert.strictEqual(recorded[0]?.links[0]?.kind, "task");
    }).pipe(Effect.provide(services)),
  );

  it.effect("names the item by its reason when it has no title and no issue", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 1, kind: "tool upgrade", title: "", issue: 0 });

      const text = yield* (yield* InboxItems).dismissByOwner(1);

      assert.strictEqual(text, 'You dismissed the item "Because".');
    }).pipe(Effect.provide(services)),
  );

  it.effect("names the pull request of an item with a pull request", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 1, kind: "ready for review", pullRequest: 9, title: "Ready" });

      const text = yield* (yield* InboxItems).dismissByOwner(1);

      assert.strictEqual(text, 'You dismissed "Ready" of PR #9 Fix.');
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives a failed message the start of its first line, cut at 40 characters", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, {
        id: 1,
        kind: "Lead failed",
        issue: 0,
        text: "  \n Short message \nmore",
      });
      yield* addItem(sql, { id: 2, kind: "Lead failed", issue: 0, text: " \n " });
      yield* addItem(sql, { id: 3, kind: "Lead failed", issue: 0, text: `${"é".repeat(41)} tail` });

      const items = yield* InboxItems;

      assert.strictEqual(
        yield* items.dismissByOwner(1),
        'You dismissed the failed message "Short message".',
      );
      assert.strictEqual(yield* items.dismissByOwner(2), "You dismissed a failed message.");
      assert.strictEqual(
        yield* items.dismissByOwner(3),
        `You dismissed the failed message "${"é".repeat(40)}…".`,
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses an open owner action item and keeps it open", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 1, kind: "owner action" });

      const error = yield* Effect.flip((yield* InboxItems).dismissByOwner(1));

      assert.strictEqual(error._tag, "InboxRefused");
      assert.strictEqual(
        error instanceof InboxRefused ? error.error : "",
        "Mark the action as done. The task waits for it.",
      );
      assert.deepStrictEqual(yield* Ref.get(records), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("dismisses a todo item through the todos and names the todo", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 4, kind: "todo", title: "API_KEY", pullRequest: 9 });

      const text = yield* (yield* InboxItems).dismissByOwner(4);

      assert.strictEqual(text, 'You dismissed the todo "API_KEY" of PR #9 Fix.');
      assert.deepStrictEqual(yield* Ref.get(todoDismissals), [4]);
      assert.deepStrictEqual(
        (yield* Ref.get(records)).map((record) => record.text),
        [text],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses a todo that the todos refuse and adds no Record", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 4, kind: "todo", title: "API_KEY", pullRequest: 9 });
      refusedTodo.value = "A mandatory todo cannot be dismissed. Mark it as done.";

      const error = yield* Effect.flip((yield* InboxItems).dismissByOwner(4));

      assert.strictEqual(error._tag, "InboxRefused");
      assert.strictEqual(error instanceof InboxRefused ? error.error : "", refusedTodo.value);
      assert.deepStrictEqual(yield* Ref.get(records), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("stores the dismissal of a missing Workstream kind for the organization", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 1, kind: "missing skills", issue: 0, title: "" });

      yield* (yield* InboxItems).dismissByOwner(1);

      assert.deepStrictEqual(yield* Ref.get(missingDismissals), ["acme missing skills"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("fails for an item that does not exist and adds no Record", () =>
    Effect.gen(function* () {
      yield* reset;

      const error = yield* Effect.flip((yield* InboxItems).dismissByOwner(99));

      assert.strictEqual(error._tag, "DatabaseError");
      assert.deepStrictEqual(yield* Ref.get(records), []);
    }).pipe(Effect.provide(services)),
  );
});

describe("the send again of the Owner", () => {
  const failed = {
    id: 5,
    kind: "Lead failed",
    issue: 0,
    title: "",
    text: "Plan the API\nNow",
    chatMessage: 12,
  };

  it.effect("adds the copy, dismisses the item and gives the Record for its chat", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, failed);

      const text = yield* (yield* InboxItems).sendAgain(5);

      assert.strictEqual(text, 'You sent the failed message "Plan the API" again.');
      assert.deepStrictEqual(yield* Ref.get(copies), [12]);
      const [row] = yield* sql`SELECT dismissed_at AS dismissedAt FROM inbox_items WHERE id = 5`;
      assert.notStrictEqual(row?.dismissedAt, null);
      assert.deepStrictEqual(yield* Ref.get(records), [{ text, chats: [chat], links: [] }]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("only dismisses the item of a message that is delivered already", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, failed);
      copyOutcome.value = "closed";

      const text = yield* (yield* InboxItems).sendAgain(5);

      assert.strictEqual(text, 'You dismissed the failed message "Plan the API".');
      const [row] = yield* sql`SELECT dismissed_at AS dismissedAt FROM inbox_items WHERE id = 5`;
      assert.notStrictEqual(row?.dismissedAt, null);
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses while Mobius restarts for an upgrade and keeps the item open", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, failed);
      copyOutcome.value = "sealed";

      const error = yield* Effect.flip((yield* InboxItems).sendAgain(5));

      assert.strictEqual(
        error instanceof InboxRefused ? error.error : "",
        "Mobius restarts for an upgrade. Send the message after the restart.",
      );
      const [row] = yield* sql`SELECT dismissed_at AS dismissedAt FROM inbox_items WHERE id = 5`;
      assert.strictEqual(row?.dismissedAt, null);
      assert.deepStrictEqual(yield* Ref.get(records), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses an item that is no open Lead failed item with a message", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { ...failed, id: 1, kind: "stopped" });
      yield* addItem(sql, { ...failed, id: 2, chatMessage: null });
      yield* addItem(sql, { ...failed, id: 3, dismissedAt: "2026-12-02T00:00:00Z" });
      const items = yield* InboxItems;

      for (const id of [1, 2, 3, 99]) {
        const error = yield* Effect.flip(items.sendAgain(id));
        assert.strictEqual(
          error instanceof InboxRefused ? error.error : "",
          "This item has no message to send again.",
        );
      }
      assert.deepStrictEqual(yield* Ref.get(copies), []);
    }).pipe(Effect.provide(services)),
  );
});

const addTask = (sql: SqlClient.SqlClient, state = "ready_for_review", pullRequest = 9) =>
  sql`INSERT INTO tasks (id, repository, issue, state, dispatched_at, pull_request, workstream_repository, workstream)
    VALUES (1, ${shop}, 41, ${state}, '', ${pullRequest}, ${shop}, 20)`;

describe("the merge of the Owner", () => {
  const ready = { id: 8, kind: "ready for review", pullRequest: 9 };

  it.effect(
    "approves the head commit with the token of the Owner, sets merging and adds the Record",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        yield* addItem(sql, ready);
        yield* addTask(sql);

        const result = yield* (yield* InboxItems).merge(8);

        assert.deepStrictEqual(yield* Ref.get(merges), [
          "approve token of 3 #9 abc",
          `lock ${shop}#41:1:`,
        ]);
        assert.strictEqual(polls.count, 1);
        assert.strictEqual(result.data.id, 8);
        assert.strictEqual(result.record, "You started the merge of PR #9 Fix.");
        assert.deepStrictEqual(yield* Ref.get(records), [
          {
            text: "You started the merge of PR #9 Fix.",
            chats: [chat],
            links: [
              { text: "PR #9 Fix", kind: "pull_request", repository: shop, number: 9, name: "" },
            ],
          },
        ]);
      }).pipe(Effect.provide(services)),
  );

  it.effect("fails for an unknown item", () =>
    Effect.gen(function* () {
      yield* reset;

      const error = yield* Effect.flip((yield* InboxItems).merge(99));

      assert.instanceOf(error, InboxNotFound);
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses an item that is not open, not ready for review or already merging", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { ...ready, id: 1, dismissedAt: "2026-12-02T00:00:00Z" });
      yield* addItem(sql, { ...ready, id: 2, kind: "stopped" });
      yield* sql`UPDATE inbox_items SET merging = 1 WHERE id = 2`;
      yield* addItem(sql, { ...ready, id: 3 });
      yield* sql`UPDATE inbox_items SET merging = 1 WHERE id = 3`;

      for (const id of [1, 2, 3]) {
        const error = yield* Effect.flip((yield* InboxItems).merge(id));
        assert.strictEqual(
          error instanceof InboxRefused ? error.error : "",
          "This item is not waiting for a merge.",
        );
      }
      assert.deepStrictEqual(yield* Ref.get(merges), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses a task that left ready for review or has another pull request", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, ready);
      const items = yield* InboxItems;

      for (const task of [
        undefined,
        { state: "working", pullRequest: 9 },
        { state: "ready_for_review", pullRequest: 10 },
      ]) {
        yield* sql`DELETE FROM tasks`;
        if (task !== undefined) {
          yield* addTask(sql, task.state, task.pullRequest);
        }
        const error = yield* Effect.flip(items.merge(8));
        assert.strictEqual(
          error instanceof InboxRefused ? error.error : "",
          "The task of #41 is not ready for review.",
        );
      }
      assert.deepStrictEqual(yield* Ref.get(merges), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses a task with a blocking todo", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, ready);
      yield* addTask(sql);
      blockingTodos.value = [31];

      const error = yield* Effect.flip((yield* InboxItems).merge(8));

      assert.strictEqual(
        error instanceof InboxRefused ? error.error : "",
        "Pull request #9 has open todos. Close them first.",
      );
      assert.deepStrictEqual(yield* Ref.get(merges), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses with the text of Go when the Owner did not authorize the App", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, ready);
      yield* addTask(sql);
      tokenError.value = "tell the Owner to open the page";

      const error = yield* Effect.flip((yield* InboxItems).merge(8));

      assert.strictEqual(
        error instanceof InboxRefused ? error.error : "",
        "tell the Owner to open the page",
      );
      assert.deepStrictEqual(yield* Ref.get(merges), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses a pull request that is merged or closed and sends no review", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, ready);
      yield* addTask(sql);
      pullState.state = "closed";

      const error = yield* Effect.flip((yield* InboxItems).merge(8));

      assert.strictEqual(
        error instanceof InboxRefused ? error.error : "",
        "Pull request #9 is already merged or closed.",
      );
      assert.deepStrictEqual(yield* Ref.get(merges), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("keeps the item open when GitHub refuses the review", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, ready);
      yield* addTask(sql);
      pullState.failApproval = true;

      const error = yield* Effect.flip((yield* InboxItems).merge(8));

      assert.instanceOf(error, GitHubError);
      assert.deepStrictEqual(yield* Ref.get(merges), []);
      assert.strictEqual(polls.count, 0);
    }).pipe(Effect.provide(services)),
  );
});
