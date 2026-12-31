import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Octokit } from "@octokit/core";
import { Effect, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { DeploymentTodos } from "../src/DeploymentTodos.ts";
import { GitHub, type Repository, UnknownRepository } from "../src/GitHub.ts";
import { GoNotices } from "../src/GoNotices.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";

const pullBody = { text: "", requests: new Array<string>() };

const fakeFetch = async (url: string | URL | Request, init?: RequestInit) => {
  const method = init?.method ?? "GET";
  pullBody.requests.push(`${method} ${new URL(String(url)).pathname}`);
  if (method === "PATCH") {
    pullBody.text = JSON.parse(String(init?.body)).body;
  }
  return new Response(JSON.stringify({ number: 9, body: pullBody.text }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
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

const services = DeploymentTodos.layer.pipe(
  Layer.provide([
    Layer.mock(GitHub)({
      repository: (fullName) =>
        fullName === shop
          ? Effect.succeed(repository)
          : Effect.fail(new UnknownRepository({ fullName })),
    }),
    Layer.mock(GoNotices)({
      publishInboxItem: (id) => Ref.update(published, (all) => [...all, `item ${id}`]),
      publishReadyItems: (task) => Ref.update(published, (all) => [...all, `ready ${task}`]),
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
    "tasks",
    "workstreams",
  ]) {
    yield* sql.unsafe(`DELETE FROM ${table}`);
  }
  yield* Ref.set(published, []);
  pullBody.text = "";
  pullBody.requests.length = 0;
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
) =>
  sql`INSERT INTO inbox_items (id, kind, organization, repository, workstream_repository, workstream, issue,
      title, text, link, pull_request, time)
    VALUES (${item}, 'todo', 'acme', ${shop}, ${shop}, 20, 41, ${name}, '', '', 9, '2026-12-01T10:30:00Z')`.pipe(
    Effect.andThen(
      sql`INSERT INTO deployment_todos (task, inbox_item, kind, name, path, line, reason, mandatory, done_at, dismissed_at)
        VALUES (1, ${item}, 'secret', ${name}, 'a', 1, 'why', ${mandatory},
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
