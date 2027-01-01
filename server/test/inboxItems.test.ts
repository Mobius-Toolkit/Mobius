import { tmpdir } from "node:os";
import { unlinkSync, writeFileSync } from "node:fs";
import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Octokit } from "@octokit/core";
import { Effect, Layer, Ref, Schema } from "effect";
import { Multipart } from "effect/http";
import { SqlClient } from "effect/sql";
import { InboxNotFound, InboxRefused, type PendingAction } from "../src/api/Inbox.ts";
import { DeploymentTodos } from "../src/DeploymentTodos.ts";
import { GitHub, type Repository } from "../src/GitHub.ts";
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
const ownerMessages = Ref.makeUnsafe<ReadonlyArray<string>>([]);
const todoDones = Ref.makeUnsafe<ReadonlyArray<string>>([]);
const copyOutcome = { value: "sent" as "sent" | "closed" | "sealed" };
const goCalls = Ref.makeUnsafe<ReadonlyArray<string>>([]);
const commentRefusal = { value: "" };
const duringPost = { run: Effect.void as Effect.Effect<void> };

const pullState = { state: "open" };
const merges = Ref.makeUnsafe<ReadonlyArray<string>>([]);
const mergeRefusal = { value: "" };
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
        blockingOfItem: (item) => Effect.succeed(item.kind === "ready for review" ? [31, 32] : []),
        marks: (todo) =>
          Effect.succeed({
            mandatory: mandatoryTodos.has(todo.name),
            afterMerge: todo.afterMerge === 1,
            text: "",
          }),
        doneTodo: (id, note) =>
          Ref.update(todoDones, (all) => [...all, `${id} ${note}`]).pipe(
            Effect.as(
              refusedTodo.value === ""
                ? { status: "ok" as const, refused: "" }
                : { status: "refused" as const, refused: refusedTodo.value },
            ),
          ),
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
        postOwnerMessage: (id, message) =>
          Ref.update(ownerMessages, (all) => [
            ...all,
            `post ${id} ${message.text} ${message.inboxItems.map((card) => card.reference).join(",")}`,
          ]),
        addDisplayOnlyOwnerMessage: (id, message) =>
          Ref.update(ownerMessages, (all) => [...all, `display ${id} ${message.text}`]),
        approveMerge: (id, commit) =>
          mergeRefusal.value === ""
            ? Ref.update(merges, (all) => [...all, `approve ${id} ${commit}`])
            : Effect.fail(new GoSocketError({ message: mergeRefusal.value })),
        ownerComment: (name, issue, body) =>
          Ref.update(goCalls, (all) => [...all, `comment ${name}#${issue} ${body}`]).pipe(
            Effect.andThen(duringPost.run),
            Effect.as(
              commentRefusal.value === ""
                ? { refused: "", id: 555, url: "https://github.com/acme/shop/issues/41#c555" }
                : { refused: commentRefusal.value, id: 0, url: "" },
            ),
          ),
        answerCommentEvents: (name, issue, comment) =>
          Ref.update(goCalls, (all) => [...all, `events ${name}#${issue} ${comment}`]),
        closeQuestionItems: (name, issue) =>
          Ref.update(goCalls, (all) => [...all, `close ${name}#${issue}`]),
        sendAgainCopy: (message) =>
          Ref.update(copies, (all) => [...all, message]).pipe(Effect.as(copyOutcome.value)),
      }),
      Layer.mock(GoSocket)({
        record: (request) => Ref.update(records, (all) => [...all, request]),
        wakePoll: Effect.sync(() => {
          polls.count += 1;
        }),
      }),
      Layer.mock(GitHub)({ repository: () => Effect.succeed(repository) }),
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
  yield* Ref.set(ownerMessages, []);
  yield* Ref.set(todoDones, []);
  copyOutcome.value = "sent";
  yield* Ref.set(goCalls, []);
  commentRefusal.value = "";
  yield* Ref.set(merges, []);
  pullState.state = "open";
  mergeRefusal.value = "";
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

describe("the merge of the Owner", () => {
  const ready = { id: 8, kind: "ready for review", pullRequest: 9 };

  it.effect("approves the head commit, wakes the poll and adds the Record", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, ready);

      const result = yield* (yield* InboxItems).merge(8);

      assert.deepStrictEqual(yield* Ref.get(merges), ["approve 8 abc"]);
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

  it.effect("refuses with the text of Go and adds no Record or poll", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, ready);
      mergeRefusal.value = "This item is not waiting for a merge.";

      const error = yield* Effect.flip((yield* InboxItems).merge(8));

      assert.strictEqual(
        error instanceof InboxRefused ? error.error : "",
        "This item is not waiting for a merge.",
      );
      assert.deepStrictEqual(yield* Ref.get(records), []);
      assert.strictEqual(polls.count, 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses a pull request that is merged or closed and sends no review", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, ready);
      pullState.state = "closed";

      const error = yield* Effect.flip((yield* InboxItems).merge(8));

      assert.strictEqual(
        error instanceof InboxRefused ? error.error : "",
        "Pull request #9 is already merged or closed.",
      );
      assert.deepStrictEqual(yield* Ref.get(merges), []);
    }).pipe(Effect.provide(services)),
  );
});

const addTodo = (sql: SqlClient.SqlClient, id: number) =>
  sql`INSERT INTO deployment_todos (task, inbox_item, kind, name, path, line, reason, mandatory, note, after_merge)
    VALUES (1, ${id}, 'secret', ${`FOO${id}`}, 'a.go', 3, 'why', 0, '', 0)`;

describe("the done of a todo item", () => {
  const files = { images: [], inboxItems: [], selections: [] };
  it.effect("stores the note, posts it to the chat for the agent and gives the Record", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 5, kind: "todo", title: "Set FOO", pullRequest: 9 });
      yield* addTodo(sql, 5);

      const done = yield* (yield* InboxItems).done(5, { note: "Set in prod.\r\nDone.", ...files });

      assert.strictEqual(done.record, 'You marked the todo "Set FOO" of PR #9 Fix as done.');
      assert.deepStrictEqual(yield* Ref.get(todoDones), ["5 Set in prod.\nDone."]);
      assert.deepStrictEqual(yield* Ref.get(ownerMessages), ["post 5 Set in prod.\nDone. "]);
      assert.deepStrictEqual(
        (yield* Ref.get(records)).map((record) => record.text),
        [done.record],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("adds no message for an empty note with no attachment", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 5, kind: "todo" });
      yield* addTodo(sql, 5);

      yield* (yield* InboxItems).done(5, { note: " ", ...files });

      assert.deepStrictEqual(yield* Ref.get(ownerMessages), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses a dismissed item, a refused todo and an item of another kind", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 5, kind: "todo", dismissedAt: "2026-12-02T00:00:00Z" });
      yield* addItem(sql, { id: 6, kind: "stopped" });
      yield* addItem(sql, { id: 7, kind: "todo" });
      yield* addTodo(sql, 5);
      yield* addTodo(sql, 7);
      refusedTodo.value = "Close it first.";
      const items = yield* InboxItems;

      const errors = yield* Effect.forEach([5, 6, 7], (id) =>
        items.done(id, { note: "", ...files }).pipe(Effect.flip),
      );

      assert.deepStrictEqual(
        errors.map((error) => error instanceof InboxRefused && error.error),
        [
          "This item is not an open todo or an open action of the Owner.",
          "This item is not an open todo or an open action of the Owner.",
          "Close it first.",
        ],
      );
      assert.deepStrictEqual(yield* Ref.get(records), []);
    }).pipe(Effect.provide(services)),
  );
});

const metadataOf = (sql: SqlClient.SqlClient, id: number) =>
  sql<{ metadata: string }>`SELECT metadata FROM inbox_items WHERE id = ${id}`.pipe(
    Effect.map(([row]) => row?.metadata ?? ""),
  );

describe("the answer of the Owner", () => {
  const files = { images: [], inboxItems: [], selections: [] };
  const answerer = Effect.gen(function* () {
    return yield* InboxItems;
  });

  it.effect("comments, stores the comment, acts on it and gives the Record", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 3, kind: "question" });
      const items = yield* answerer;

      const answered = yield* items.answer(3, { text: "Cents.\r\nNow.", ...files });

      assert.strictEqual(answered.data.url, "https://github.com/acme/shop/issues/41#c555");
      assert.strictEqual(answered.record, "You answered #41 Fix the footer.");
      assert.deepStrictEqual(yield* Ref.get(goCalls), [
        "comment acme/shop#41 Cents.\nNow.",
        "events acme/shop#41 555",
        "close acme/shop#41",
      ]);
      assert.deepStrictEqual(yield* Ref.get(ownerMessages), ["display 3 Cents.\nNow."]);
      const metadata = JSON.parse(yield* metadataOf(sql, 3));
      assert.deepStrictEqual(metadata.github, { answers: [555], handledAnswer: 555 });
      assert.deepStrictEqual(
        (yield* Ref.get(records)).map((record) => record.text),
        [answered.record],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("writes the Inbox items and the selections as Markdown before the text", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 3, kind: "question" });
      const items = yield* answerer;

      yield* items.answer(3, {
        text: "Yes.",
        images: [],
        inboxItems: [{ reference: "#4", title: "Plan", reason: "", link: "https://x/4" }],
        selections: [
          {
            source: "inbox",
            text: "A\nB",
            context: "",
            reference: "#41",
            link: "",
            part: "question",
            messageId: 0,
            messageAuthor: "",
          },
        ],
      });

      assert.deepStrictEqual(
        (yield* Ref.get(goCalls))[0],
        [
          "comment acme/shop#41 Inbox item: #4 Plan (https://x/4)",
          "",
          "_Inbox item #41 · question_",
          "",
          "> A",
          "> B",
          "",
          "Yes.",
        ].join("\n"),
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("names the chat in the comment of an answer that has only an image", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 3, kind: "question" });
      const items = yield* answerer;
      const path = `${tmpdir()}/answer-image-${process.pid}.png`;
      writeFileSync(path, new Uint8Array([1, 2, 3]));
      const image = yield* Schema.decodeUnknownEffect(
        Schema.toCodecJson(Multipart.PersistedFileSchema),
      )({
        key: "images",
        name: "a.png",
        contentType: "image/png",
        path,
      });

      yield* items.answer(3, {
        text: "",
        images: [image],
      });

      assert.strictEqual(
        (yield* Ref.get(goCalls))[0],
        "comment acme/shop#41 The images of my answer are in the Lead chat.",
      );
      assert.strictEqual(
        (yield* Ref.get(ownerMessages)).at(-1),
        "post 3 Images of my answer on #41: https://github.com/acme/shop/issues/41#c555 ",
      );
      unlinkSync(path);
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses a question that is closed and posts no comment", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 3, kind: "question", dismissedAt: "2026-12-02T00:00:00Z" });
      const items = yield* answerer;

      const error = yield* Effect.flip(items.answer(3, { text: "Dollars.", ...files }));

      assert.strictEqual(
        error instanceof InboxRefused && error.error,
        "This question is already answered or closed.",
      );
      assert.deepStrictEqual(yield* Ref.get(goCalls), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives the refusal of Go when the Owner did not authorize the App", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 3, kind: "question" });
      commentRefusal.value = "Authorize the Mobius App first.";
      const items = yield* answerer;

      const error = yield* Effect.flip(items.answer(3, { text: "Cents.", ...files }));

      assert.strictEqual(error instanceof InboxRefused && error.error, commentRefusal.value);
      assert.deepStrictEqual(yield* Ref.get(records), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("marks the item as answering from before the comment until the answer ends", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 3, kind: "question" });
      const items = yield* answerer;
      const seen = yield* Ref.make("");
      duringPost.run = metadataOf(sql, 3).pipe(
        Effect.flatMap((text) => Ref.set(seen, text)),
        Effect.orDie,
      );

      yield* items.answer(3, { text: "Cents.", ...files });
      duringPost.run = Effect.void;

      assert.isAbove(JSON.parse(yield* Ref.get(seen)).github.answering.n, 0);
      const after = JSON.parse(yield* metadataOf(sql, 3)).github;
      assert.strictEqual(after.answering, undefined);
      assert.strictEqual(after.answerClaim, undefined);
      assert.deepStrictEqual(after.answers, [555]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses a second answer to a question that an answer holds, not a stale mark", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 3, kind: "question" });
      const items = yield* answerer;
      yield* sql`UPDATE inbox_items SET metadata = json_set(metadata, '$.github.answerClaim', CAST(strftime('%s', 'now') AS INTEGER)) WHERE id = 3`;

      const error = yield* Effect.flip(items.answer(3, { text: "Dollars.", ...files }));

      assert.strictEqual(
        error instanceof InboxRefused && error.error,
        "This question is already answered or closed.",
      );
      assert.deepStrictEqual(yield* Ref.get(goCalls), []);

      yield* sql`UPDATE inbox_items SET metadata = json_set(metadata, '$.github.answerClaim', 1) WHERE id = 3`;
      const answered = yield* items.answer(3, { text: "Dollars.", ...files });

      assert.strictEqual(answered.data.url, "https://github.com/acme/shop/issues/41#c555");
    }).pipe(Effect.provide(services)),
  );

  it.effect("keeps the mark of an answer while another answer to the same item ends", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 3, kind: "stopped" });
      const items = yield* answerer;
      const seen = yield* Ref.make("");
      duringPost.run = Effect.gen(function* () {
        duringPost.run = Effect.void;
        yield* items.answer(3, { text: "Second.", ...files });
        yield* Ref.set(seen, yield* metadataOf(sql, 3));
      }).pipe(Effect.orDie);

      yield* items.answer(3, { text: "First.", ...files });
      duringPost.run = Effect.void;

      assert.strictEqual(JSON.parse(yield* Ref.get(seen)).github.answering.n, 1);
      assert.strictEqual(JSON.parse(yield* metadataOf(sql, 3)).github.answering, undefined);
    }).pipe(Effect.provide(services)),
  );

  it.effect("acts on no comment for an item that is no question", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 3, kind: "stopped" });
      const items = yield* answerer;

      yield* items.answer(3, { text: "Continue.", ...files });

      assert.deepStrictEqual(yield* Ref.get(goCalls), ["comment acme/shop#41 Continue."]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives an answer of the Coordinator to its chat and dismisses the item", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 3, kind: "question", issue: 0, title: "" });
      yield* sql`UPDATE inbox_items SET repository = '' WHERE id = 3`;
      const items = yield* answerer;

      const answered = yield* items.answer(3, { text: "Yes.", ...files });

      assert.strictEqual(answered.data.url, "");
      assert.deepStrictEqual(yield* Ref.get(ownerMessages), ["post 3 Yes. "]);
      assert.deepStrictEqual(yield* Ref.get(goCalls), []);
      const [row] = yield* sql<{ answer: string; dismissed: number }>`
        SELECT answer, dismissed_at IS NOT NULL AS dismissed FROM inbox_items WHERE id = 3`;
      assert.deepStrictEqual(row, { answer: "Yes.", dismissed: 1 });
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives 400 for an empty answer and an item with no issue, and 404 for no item", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 3, kind: "Lead failed", issue: 0 });
      const items = yield* answerer;

      const errors = yield* Effect.forEach(
        [
          [3, " \n"],
          [3, "Cents."],
          [99, "Cents."],
        ] as const,
        ([id, text]) => items.answer(id, { text, ...files }).pipe(Effect.flip),
      );

      assert.deepStrictEqual(
        errors.map((error) => [error._tag, "error" in error ? error.error : ""]),
        [
          ["BadRequest", "The text must not be empty."],
          ["BadRequest", "The Inbox item has no issue."],
          ["InboxNotFound", "The Inbox has no such item."],
        ],
      );
    }).pipe(Effect.provide(services)),
  );
});
