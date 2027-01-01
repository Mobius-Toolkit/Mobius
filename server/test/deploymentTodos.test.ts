import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Octokit } from "@octokit/core";
import { type Context, Effect, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { DeploymentTodos } from "../src/DeploymentTodos.ts";
import { GitHub, type Repository, UnknownRepository } from "../src/GitHub.ts";
import { GoNotices } from "../src/GoNotices.ts";
import { Inbox } from "../src/Inbox.ts";
import { GoSession } from "../src/GoSession.ts";
import { type ChatRecord, GoSocket } from "../src/GoSocket.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";

const pullBody = { text: "", requests: new Array<string>() };
const pullState = {
  state: "open",
  draft: true,
  nodeId: "PR_9",
  failRead: false,
  failReady: false,
};

const fakeFetch = async (url: string | URL | Request, init?: RequestInit) => {
  const method = init?.method ?? "GET";
  const pathname = new URL(String(url)).pathname;
  pullBody.requests.push(`${method} ${pathname}`);
  if (pathname === "/graphql") {
    const bodyText = String(init?.body ?? "");
    if (bodyText.includes("markPullRequestReadyForReview")) {
      if (pullState.failReady) {
        return new Response(JSON.stringify({ message: "server error" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      pullState.draft = false;
      return new Response(
        JSON.stringify({
          data: { markPullRequestReadyForReview: { pullRequest: { id: pullState.nodeId } } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
  }
  if (method === "GET" && pathname.endsWith("/pulls/9") && pullState.failRead) {
    return new Response(JSON.stringify({ message: "server error" }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });
  }
  if (method === "PATCH") {
    pullBody.text = JSON.parse(String(init?.body)).body;
  }
  return new Response(
    JSON.stringify({
      number: 9,
      body: pullBody.text,
      state: pullState.state,
      draft: pullState.draft,
      node_id: pullState.nodeId,
    }),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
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

const published = Ref.makeUnsafe<ReadonlyArray<string>>([]);
const records = Ref.makeUnsafe<ReadonlyArray<typeof ChatRecord.Type>>([]);
const leadEvents = Ref.makeUnsafe<
  ReadonlyArray<Parameters<Context.Service.Shape<typeof GoSession>["leadEvent"]>[0]>
>([]);

const services = DeploymentTodos.layer.pipe(
  Layer.provide([
    Layer.mock(GitHub)({
      repository: (fullName) =>
        fullName === shop
          ? Effect.succeed(repository)
          : Effect.fail(new UnknownRepository({ fullName })),
    }),
    Layer.unwrap(
      Effect.map(SqlClient.SqlClient, (sql) =>
        Layer.mergeAll(
          Layer.mock(Inbox)({
            publishItem: (id) => Ref.update(published, (all) => [...all, `item ${id}`]),
            publishReadyItems: (task) => Ref.update(published, (all) => [...all, `ready ${task}`]),
            dismiss: (id) =>
              sql`UPDATE inbox_items SET dismissed_at = '2026-12-03T00:00:00Z' WHERE id = ${id}`.pipe(
                Effect.orDie,
                Effect.andThen(Ref.update(published, (all) => [...all, `dismiss ${id}`])),
              ),
            setMergeItems: (repo, issue, merging, reason) =>
              Ref.update(published, (all) => [
                ...all,
                `merge ${repo}#${issue}:${merging}:${reason}`,
              ]).pipe(Effect.as(true)),
          }),
          Layer.mock(GoNotices)({
            approveWaitingTask: (task) =>
              Ref.update(published, (all) => [...all, `approve ${task}`]),
          }),
        ),
      ),
    ),
    Layer.mock(GoSocket)({
      record: (request) => Ref.update(records, (all) => [...all, request]),
    }),
    Layer.mock(GoSession)({
      leadEvent: (request) => Ref.update(leadEvents, (all) => [...all, request]),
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
  for (const table of [
    "deployment_needs",
    "deployment_todos",
    "inbox_items",
    "issues",
    "tasks",
    "workstreams",
  ]) {
    yield* sql.unsafe(`DELETE FROM ${table}`);
  }
  yield* Ref.set(published, []);
  yield* Ref.set(records, []);
  yield* Ref.set(leadEvents, []);
  pullBody.text = "";
  pullBody.requests.length = 0;
  pullState.state = "open";
  pullState.draft = true;
  pullState.nodeId = "PR_9";
  pullState.failRead = false;
  pullState.failReady = false;
});

const addTask = (sql: SqlClient.SqlClient, state = "ready_for_review") =>
  sql`INSERT INTO tasks (id, repository, issue, workstream, state, dispatched_at, workstream_repository, pull_request)
    VALUES (1, ${shop}, 41, 20, ${state}, '', ${shop}, 9)`;

const addNeed = (
  sql: SqlClient.SqlClient,
  name: string,
  mandatory: number,
  afterMerge: number,
  task = 1,
) =>
  sql`INSERT INTO deployment_needs (task, head, kind, name, path, line, reason, mandatory, after_merge)
    VALUES (${task}, 'h', 'secret', ${name}, 'a', 1, 'why', ${mandatory}, ${afterMerge})`;

const addTodo = (
  sql: SqlClient.SqlClient,
  item: number,
  name: string,
  mandatory: number,
  state: "open" | "done" | "dismissed",
  afterMerge = 0,
  id?: number,
) =>
  sql`INSERT INTO inbox_items (id, kind, organization, repository, workstream_repository, workstream, issue,
      title, text, link, pull_request, time)
    VALUES (${item}, 'todo', 'acme', ${shop}, ${shop}, 20, 41, ${name}, '', '', 9, '2026-12-01T10:30:00Z')`.pipe(
    Effect.andThen(
      id === undefined
        ? sql`INSERT INTO deployment_todos (task, inbox_item, kind, name, path, line, reason, mandatory, after_merge, done_at, dismissed_at)
            VALUES (1, ${item}, 'secret', ${name}, 'a', 1, 'why', ${mandatory}, ${afterMerge},
              ${state === "done" ? "2026-12-02T00:00:00Z" : null},
              ${state === "dismissed" ? "2026-12-02T00:00:00Z" : null})`
        : sql`INSERT INTO deployment_todos (id, task, inbox_item, kind, name, path, line, reason, mandatory, after_merge, done_at, dismissed_at)
            VALUES (${id}, 1, ${item}, 'secret', ${name}, 'a', 1, 'why', ${mandatory}, ${afterMerge},
              ${state === "done" ? "2026-12-02T00:00:00Z" : null},
              ${state === "dismissed" ? "2026-12-02T00:00:00Z" : null})`,
    ),
  );

const readyItem = {
  kind: "ready for review",
  dismissed: false,
  repository: shop,
  issue: 41,
  pullRequest: 9,
};

describe("the blocking todos", () => {
  it.effect(
    "give the todo items of the needs that are not after merge, oldest first, and 0 for no todo",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        yield* addTask(sql);
        yield* addNeed(sql, "b", 1, 0);
        yield* addNeed(sql, "a", 1, 0);
        yield* addNeed(sql, "later", 1, 1);
        yield* addNeed(sql, "none", 0, 0);
        yield* addTodo(sql, 7, "b", 1, "open");
        yield* addTodo(sql, 5, "a", 1, "open");

        const todos = yield* DeploymentTodos;

        assert.deepStrictEqual(yield* todos.blockingItems(1), [0, 5, 7]);
        assert.deepStrictEqual(yield* todos.blockingOfItem(readyItem), [5, 7]);
      }).pipe(Effect.provide(services)),
  );

  it.effect(
    "close a mandatory todo only when it is done, and an optional one also when dismissed",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        yield* addTask(sql);
        yield* addNeed(sql, "mandatory", 1, 0);
        yield* addNeed(sql, "optional", 0, 0);
        yield* addNeed(sql, "done", 1, 0);
        yield* addTodo(sql, 1, "mandatory", 1, "dismissed");
        yield* addTodo(sql, 2, "optional", 0, "dismissed");
        yield* addTodo(sql, 3, "done", 1, "done");

        assert.deepStrictEqual(yield* (yield* DeploymentTodos).blockingItems(1), [1]);
      }).pipe(Effect.provide(services)),
  );

  it.effect("give none for another item, a dismissed item, or another pull request", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addTask(sql);
      yield* addNeed(sql, "a", 1, 0);
      yield* addTodo(sql, 5, "a", 1, "open");
      const todos = yield* DeploymentTodos;

      assert.deepStrictEqual(yield* todos.blockingOfItem({ ...readyItem, kind: "todo" }), []);
      assert.deepStrictEqual(yield* todos.blockingOfItem({ ...readyItem, dismissed: true }), []);
      assert.deepStrictEqual(yield* todos.blockingOfItem({ ...readyItem, pullRequest: 10 }), []);
      assert.deepStrictEqual(yield* todos.blockingOfItem({ ...readyItem, issue: 42 }), []);
    }).pipe(Effect.provide(services)),
  );
});

describe("the todo marks", () => {
  it.effect("come from the need, or from the todo when the need list has none", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addTask(sql);
      yield* addNeed(sql, "a", 1, 1);
      const todos = yield* DeploymentTodos;
      const todo = { task: 1, kind: "secret", name: "a", mandatory: 0, afterMerge: 0 };

      assert.deepStrictEqual(yield* todos.marks(todo), {
        mandatory: true,
        afterMerge: true,
        text: "mandatory, after merge",
      });
      assert.deepStrictEqual(yield* todos.marks({ ...todo, name: "gone" }), {
        mandatory: false,
        afterMerge: false,
        text: "optional",
      });
    }).pipe(Effect.provide(services)),
  );
});

describe("the open todos section", () => {
  it.effect("says that no todo is open", () =>
    Effect.gen(function* () {
      yield* reset;

      assert.strictEqual(
        yield* (yield* DeploymentTodos).openSection(shop, 20),
        "# Open todos\n\nNo todo is open.\n\n",
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives a line for each open todo of the Workstream", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addTask(sql);
      yield* addNeed(sql, "a", 1, 0);
      yield* addNeed(sql, "b", 0, 1);
      yield* addNeed(sql, "c", 0, 0);
      yield* addTodo(sql, 1, "a", 0, "open");
      yield* addTodo(sql, 2, "b", 0, "open");
      yield* addTodo(sql, 3, "c", 0, "done");
      yield* sql`UPDATE inbox_items SET dismissed_at = '2026-12-02T00:00:00Z' WHERE id = 3`;

      assert.strictEqual(
        yield* (yield* DeploymentTodos).openSection(shop, 20),
        "# Open todos\n\n- todo 1: a (mandatory), PR #9\n- todo 2: b (optional, after merge), PR #9\n\n",
      );
    }).pipe(Effect.provide(services)),
  );
});

const todoRows = (sql: SqlClient.SqlClient) =>
  sql<{ name: string; inbox_item: number; mandatory: number; dismissed_at: string | null }>`
    SELECT name, inbox_item, mandatory, dismissed_at FROM deployment_todos ORDER BY id`;

describe("the todo writes", () => {
  it.effect("add a todo for each new need and publish the ready items once", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addTask(sql);
      yield* sql`INSERT INTO workstreams (repository, number, title, state) VALUES (${shop}, 20, 'Launch', 'open')`;
      yield* addNeed(sql, "a", 1, 0);
      yield* addNeed(sql, "b", 0, 1);
      const todos = yield* DeploymentTodos;

      const first = yield* todos.addTodos(1, 9);

      assert.deepStrictEqual(first, { names: ["a", "b"], failed: "" });
      const items = yield* sql<{
        id: number;
        title: string;
        reason: string;
        text: string;
      }>`SELECT id, title, reason, text FROM inbox_items ORDER BY id`;
      assert.deepStrictEqual(
        items.map((item) => `${item.title} | ${item.reason} | ${item.text}`),
        [
          "a | mandatory · Launch | secret: a\nwhy\na:1",
          "b | optional · Launch | secret: b\nwhy\na:1",
        ],
      );
      const [first1, first2] = items;
      assert.deepStrictEqual(yield* Ref.get(published), [
        `item ${first1?.id}`,
        `item ${first2?.id}`,
        "ready 1",
      ]);
      assert.deepStrictEqual(
        (yield* todoRows(sql)).map((row) => [row.name, row.inbox_item, row.mandatory]),
        [
          ["a", first1?.id, 1],
          ["b", first2?.id, 0],
        ],
      );

      assert.deepStrictEqual(yield* todos.addTodos(1, 9), { names: [], failed: "" });
      assert.strictEqual((yield* Ref.get(published)).length, 3);
    }).pipe(Effect.provide(services)),
  );

  it.effect("set the mandatory value of the need on the row and the reason of the open item", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addTask(sql);
      yield* sql`INSERT INTO workstreams (repository, number, title, state) VALUES (${shop}, 20, 'Launch', 'open')`;
      yield* addNeed(sql, "a", 1, 0);
      yield* addTodo(sql, 5, "a", 0, "open");

      const result = yield* (yield* DeploymentTodos).addTodos(1, 9);

      assert.deepStrictEqual(result, { names: [], failed: "" });
      assert.strictEqual((yield* todoRows(sql))[0]?.mandatory, 1);
      const items = yield* sql<{ reason: string }>`SELECT reason FROM inbox_items WHERE id = 5`;
      assert.strictEqual(items[0]?.reason, "mandatory · Launch");
      assert.deepStrictEqual(yield* Ref.get(published), ["item 5", "ready 1"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("open a dismissed todo of a mandatory need again with a new item", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addTask(sql);
      yield* addNeed(sql, "a", 1, 0);
      yield* addTodo(sql, 5, "a", 0, "dismissed");

      const result = yield* (yield* DeploymentTodos).addTodos(1, 9);

      assert.deepStrictEqual(result, { names: ["a"], failed: "" });
      const [row] = yield* todoRows(sql);
      assert.deepStrictEqual([row?.mandatory, row?.dismissed_at], [1, null]);
      assert.notStrictEqual(row?.inbox_item, 5);
      assert.deepStrictEqual(yield* Ref.get(published), [`item ${row?.inbox_item}`, "ready 1"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("leave a done todo as it is", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addTask(sql);
      yield* addNeed(sql, "a", 1, 0);
      yield* addTodo(sql, 5, "a", 0, "done");

      const result = yield* (yield* DeploymentTodos).addTodos(1, 9);

      assert.deepStrictEqual(result, { names: [], failed: "" });
      assert.strictEqual((yield* todoRows(sql))[0]?.mandatory, 0);
      assert.deepStrictEqual(yield* Ref.get(published), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("write the section before the screenshots section, and write nothing twice", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addTask(sql);
      yield* addNeed(sql, "a", 1, 0);
      yield* addNeed(sql, "b", 0, 1);
      yield* addTodo(sql, 1, "a", 1, "open");
      yield* addTodo(sql, 2, "b", 0, "done");
      pullBody.text = "Text\n\n<!-- screenshots -->\nShots\n<!-- /screenshots -->";
      const todos = yield* DeploymentTodos;

      yield* todos.writeTodos(1, shop, 9);

      assert.strictEqual(
        pullBody.text,
        "Text\n\n<!-- todos -->\n### Deployment todos\n\n- [ ] a (mandatory, open)\n- [x] b (optional, after merge, done)\n<!-- /todos -->\n\n<!-- screenshots -->\nShots\n<!-- /screenshots -->",
      );
      const writes = pullBody.requests.filter((one) => one.startsWith("PATCH")).length;
      yield* todos.writeTodos(1, shop, 9);
      assert.strictEqual(pullBody.requests.filter((one) => one.startsWith("PATCH")).length, writes);
    }).pipe(Effect.provide(services)),
  );

  it.effect("remove the section when no todo has a need, and touch nothing with no todo", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addTask(sql);
      const todos = yield* DeploymentTodos;
      yield* todos.writeTodos(1, shop, 9);
      assert.deepStrictEqual(pullBody.requests, []);

      yield* addTodo(sql, 1, "a", 1, "open");
      pullBody.text = "Text\n\n<!-- todos -->\nold\n<!-- /todos -->\n\nTail";
      yield* todos.writeTodos(1, shop, 9);

      assert.strictEqual(pullBody.text, "Text\n\nTail");
    }).pipe(Effect.provide(services)),
  );
});

const todoCloseRows = (sql: SqlClient.SqlClient) =>
  sql<{ note: string; done_at: string | null; dismissed_at: string | null }>`
    SELECT note, done_at, dismissed_at FROM deployment_todos ORDER BY id`;

describe("the todo close", () => {
  it.effect("refuses unknown, closed, and non-todo items in doneTodo and dismissTodo", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO inbox_items (id, kind, organization, repository, workstream_repository, workstream, issue,
          title, text, link, pull_request, time)
        VALUES (9, 'approval', 'acme', ${shop}, ${shop}, 20, 41, 'Review', '', '', 9, '2026-12-01T10:30:00Z')`;
      yield* addTodo(sql, 1, "a", 1, "open");
      yield* addTodo(sql, 2, "b", 0, "open");
      yield* sql`UPDATE inbox_items SET dismissed_at = '2026-12-02T00:00:00Z' WHERE id = 2`;
      const todos = yield* DeploymentTodos;

      assert.deepStrictEqual(yield* todos.doneTodo(999, "note"), {
        status: "not_found",
        refused: "",
      });
      assert.deepStrictEqual(yield* todos.doneTodo(9, "note"), {
        status: "refused",
        refused: "This item is not an open todo or an open action of the Owner.",
      });
      assert.deepStrictEqual(yield* todos.doneTodo(2, "note"), {
        status: "refused",
        refused: "This item is not an open todo or an open action of the Owner.",
      });
      assert.deepStrictEqual(yield* todos.dismissTodo(999), {
        status: "not_found",
        refused: "",
      });
      assert.deepStrictEqual(yield* todos.dismissTodo(9), {
        status: "refused",
        refused: "This item is not an open todo.",
      });
      assert.deepStrictEqual(yield* todos.dismissTodo(2), {
        status: "refused",
        refused: "This item is not an open todo.",
      });
      assert.deepStrictEqual(yield* todos.dismissTodo(1), {
        status: "refused",
        refused: "A mandatory todo cannot be dismissed. Mark it as done.",
      });
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "doneTodo writes the PR body, readies a draft PR, clears block reasons, approves a waiting task, and adds todos_closed",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO workstreams (id, repository, number, title, state, auto_merge, evergreen)
          VALUES (1, ${shop}, 20, 'Launch', 'open', 1, 0)`;
        yield* sql`INSERT INTO issues (id, repository, number, title, body, state, author, workstream)
          VALUES (1, ${shop}, 41, 'Add plan model', '', 'closed', 'owner', 1)`;
        yield* addTask(sql);
        yield* addNeed(sql, "a", 1, 0);
        yield* addTodo(sql, 1, "a", 1, "open");
        yield* sql`INSERT INTO inbox_items (id, kind, organization, repository, workstream_repository, workstream, issue,
            title, text, link, pull_request, merge_refusal, time)
          VALUES (2, 'ready for review', 'acme', ${shop}, ${shop}, 20, 41, 'Ready', '', '', 9,
            'Mobius merges after you close the open todos.', '2026-12-01T10:30:00Z')`;
        const todos = yield* DeploymentTodos;

        const result = yield* todos.doneTodo(1, "Set in prod.");

        assert.deepStrictEqual(result, { status: "ok", refused: "" });
        const [row] = yield* todoCloseRows(sql);
        assert.strictEqual(row?.note, "Set in prod.");
        assert.isNotNull(row?.done_at);
        assert.isNull(row?.dismissed_at);
        assert.isFalse(pullState.draft);
        assert.include(pullBody.text, "- [x] a (mandatory, done)");
        assert.deepStrictEqual(yield* Ref.get(published), [
          `merge ${shop}#41:0:`,
          "approve 1",
          "ready 1",
          "dismiss 1",
        ]);
        assert.deepStrictEqual(yield* Ref.get(leadEvents), [
          {
            workstreamRepository: shop,
            workstream: 20,
            repository: "",
            issue: 0,
            kind: "todos_closed",
            text: "The Owner closed the last open todo of the Workstream. All tasks of the Workstream are closed.",
            links: [],
          },
        ]);
      }).pipe(Effect.provide(services)),
  );

  it.effect(
    "doneTodo keeps the item open when a GitHub step fails and sets merging items when an approval exists",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO workstreams (id, repository, number, title, state, auto_merge, evergreen)
          VALUES (1, ${shop}, 20, 'Launch', 'open', 0, 1)`;
        yield* addTask(sql);
        yield* sql`UPDATE tasks SET approved_review = 'rev_1' WHERE id = 1`;
        yield* addNeed(sql, "a", 1, 0);
        yield* addTodo(sql, 1, "a", 1, "open");
        const todos = yield* DeploymentTodos;

        pullState.failRead = true;
        const failed = yield* todos.doneTodo(1, "Set in prod.").pipe(Effect.flip);
        assert.strictEqual(failed._tag, "GitHubError");
        assert.deepStrictEqual(yield* Ref.get(published), []);

        pullState.failRead = false;
        const ok = yield* todos.doneTodo(1, "Set in prod.");
        assert.deepStrictEqual(ok, { status: "ok", refused: "" });
        assert.deepStrictEqual(yield* Ref.get(published), [
          `merge ${shop}#41:1:`,
          "ready 1",
          "dismiss 1",
        ]);
        assert.deepStrictEqual(yield* Ref.get(leadEvents), []);
      }).pipe(Effect.provide(services)),
  );

  it.effect("dismissTodo closes an optional todo and skips todos_closed when evergreen", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO workstreams (id, repository, number, title, state, auto_merge, evergreen)
        VALUES (1, ${shop}, 20, 'Launch', 'open', 0, 1)`;
      yield* addTask(sql);
      yield* addNeed(sql, "opt", 0, 0);
      yield* addTodo(sql, 1, "opt", 0, "open");

      const result = yield* (yield* DeploymentTodos).dismissTodo(1);

      assert.deepStrictEqual(result, { status: "ok", refused: "" });
      const [row] = yield* todoCloseRows(sql);
      assert.isNull(row?.done_at);
      assert.isNotNull(row?.dismissed_at);
      assert.isFalse(pullState.draft);
      assert.deepStrictEqual(yield* Ref.get(published), ["ready 1", "dismiss 1"]);
      assert.deepStrictEqual(yield* Ref.get(leadEvents), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("closeTodoTool validates inputs and writes a Record with no todos_closed event", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO workstreams (id, repository, number, title, state, finished_at)
        VALUES (1, ${shop}, 20, 'Launch', 'open', '2026-12-01T00:00:00Z')`;
      yield* sql`INSERT INTO issues (id, repository, number, title, body, state, author, workstream)
        VALUES (1, ${shop}, 41, 'Add plan model', '', 'open', 'owner', 1)`;
      yield* addTask(sql);
      yield* addNeed(sql, "a", 1, 0);
      yield* addNeed(sql, "b", 0, 0);
      yield* addTodo(sql, 1, "a", 1, "open", 0, 11);
      yield* addTodo(sql, 2, "b", 0, "open", 0, 12);
      const todos = yield* DeploymentTodos;

      assert.deepStrictEqual(
        yield* todos.closeTodoTool({
          repository: shop,
          workstream: 20,
          todo: 11,
          action: "bad",
          note: "ok",
        }),
        { text: "", refused: "action must be done or dismiss." },
      );
      assert.deepStrictEqual(
        yield* todos.closeTodoTool({
          repository: shop,
          workstream: 20,
          todo: 11,
          action: "done",
          note: "  ",
        }),
        { text: "", refused: "note must not be empty." },
      );
      assert.deepStrictEqual(
        yield* todos.closeTodoTool({
          repository: shop,
          workstream: 20,
          todo: 99,
          action: "done",
          note: "ok",
        }),
        { text: "", refused: "No todo has the ID 99." },
      );
      assert.deepStrictEqual(
        yield* todos.closeTodoTool({
          repository: shop,
          workstream: 21,
          todo: 11,
          action: "done",
          note: "ok",
        }),
        { text: "", refused: "The todo 11 is not a todo of this Workstream." },
      );
      assert.deepStrictEqual(
        yield* todos.closeTodoTool({
          repository: shop,
          workstream: 20,
          todo: 11,
          action: "dismiss",
          note: "ok",
        }),
        { text: "", refused: "A mandatory todo cannot be dismissed. Mark it as done." },
      );

      const first = yield* todos.closeTodoTool({
        repository: shop,
        workstream: 20,
        todo: 11,
        action: "done",
        note: "Checked",
      });
      assert.deepStrictEqual(first, { text: "Closed the todo 11.", refused: "" });
      assert.deepStrictEqual(
        yield* todos.closeTodoTool({
          repository: shop,
          workstream: 20,
          todo: 11,
          action: "done",
          note: "ok",
        }),
        { text: "", refused: "The todo 11 is closed." },
      );

      const second = yield* todos.closeTodoTool({
        repository: shop,
        workstream: 20,
        todo: 12,
        action: "dismiss",
        note: "Unused",
      });
      assert.deepStrictEqual(second, {
        text: "Closed the todo 12. No todo of the Workstream is open.",
        refused: "",
      });
      assert.deepStrictEqual(yield* Ref.get(leadEvents), []);
      assert.deepStrictEqual(yield* Ref.get(records), [
        {
          text: 'The Lead marked the todo "a" of PR #9 Add plan model as done: Checked',
          chats: [{ organization: "acme", repository: shop, workstream: 20 }],
          links: [
            {
              text: "PR #9 Add plan model",
              kind: "pull_request",
              repository: shop,
              number: 9,
              name: "",
            },
          ],
        },
        {
          text: 'The Lead dismissed the todo "b" of PR #9 Add plan model: Unused',
          chats: [{ organization: "acme", repository: shop, workstream: 20 }],
          links: [
            {
              text: "PR #9 Add plan model",
              kind: "pull_request",
              repository: shop,
              number: 9,
              name: "",
            },
          ],
        },
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "closeTodoStep skips after-merge needs and blocked tasks, and clearBlockReason checks reasons",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO workstreams (id, repository, number, title, state, auto_merge)
        VALUES (1, ${shop}, 20, 'Launch', 'open', 1)`;
        yield* addTask(sql);
        yield* addNeed(sql, "later", 1, 1);
        yield* addTodo(sql, 1, "later", 1, "open", 1);
        const todos = yield* DeploymentTodos;

        yield* todos.clearBlockReason(shop, 41);
        assert.deepStrictEqual(yield* Ref.get(published), []);

        yield* sql`INSERT INTO inbox_items (id, kind, organization, repository, workstream_repository, workstream, issue,
          title, text, link, pull_request, merge_refusal, time)
        VALUES (2, 'ready for review', 'acme', ${shop}, ${shop}, 20, 41, 'Ready', '', '', 9,
          'Autopilot paused: no automatic merge.', '2026-12-01T10:30:00Z')`;
        yield* todos.clearBlockReason(shop, 41);
        assert.deepStrictEqual(yield* Ref.get(published), [`merge ${shop}#41:0:`]);

        yield* Ref.set(published, []);
        assert.deepStrictEqual(yield* todos.doneTodo(1, "Added"), { status: "ok", refused: "" });
        assert.isTrue(pullState.draft);
        assert.deepStrictEqual(yield* Ref.get(published), ["ready 1", "dismiss 1"]);
      }).pipe(Effect.provide(services)),
  );
});
