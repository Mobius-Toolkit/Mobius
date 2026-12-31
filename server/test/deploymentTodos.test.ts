import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { DeploymentTodos } from "../src/DeploymentTodos.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";

const services = DeploymentTodos.layer.pipe(
  Layer.provideMerge(
    Layer.unwrap(
      testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
    ),
  ),
  Layer.provideMerge(BunServices.layer),
);

const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const table of ["deployment_needs", "deployment_todos", "inbox_items", "tasks"]) {
    yield* sql.unsafe(`DELETE FROM ${table}`);
  }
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
