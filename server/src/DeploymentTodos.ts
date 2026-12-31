import { Context, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";

export const Todo = Schema.Struct({
  task: Schema.Int,
  kind: Schema.String,
  name: Schema.String,
  mandatory: Schema.Int,
  afterMerge: Schema.Int,
});

export const Marks = Schema.Struct({
  mandatory: Schema.Boolean,
  afterMerge: Schema.Boolean,
  text: Schema.String,
});

export const ReadyItem = Schema.Struct({
  kind: Schema.String,
  dismissed: Schema.Boolean,
  repository: Schema.String,
  issue: Schema.Int,
  pullRequest: Schema.Int,
});

const Need = Schema.Struct({
  kind: Schema.String,
  name: Schema.String,
  mandatory: Schema.Int,
  afterMerge: Schema.Int,
});

const BlockingTodo = Schema.Struct({
  inboxItem: Schema.Int,
  doneAt: Schema.NullOr(Schema.String),
  dismissedAt: Schema.NullOr(Schema.String),
});

const OpenTodo = Schema.Struct({
  id: Schema.Int,
  task: Schema.Int,
  kind: Schema.String,
  name: Schema.String,
  mandatory: Schema.Int,
  afterMerge: Schema.Int,
  title: Schema.String,
  repository: Schema.String,
  workstreamRepository: Schema.String,
  pullRequest: Schema.Int,
});

const marksText = (mandatory: boolean, afterMerge: boolean) =>
  `${mandatory ? "mandatory" : "optional"}${afterMerge ? ", after merge" : ""}`;

const eventRef = (workstreamRepository: string, repository: string, number: number) =>
  repository === workstreamRepository ? `#${number}` : `${repository}#${number}`;

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

export class DeploymentTodos extends Context.Service<
  DeploymentTodos,
  {
    // blockingItems gives the Inbox item of the todo of each deployment need of the task that is not an after-merge need
    // and has no closed todo, oldest first. A mandatory todo is closed when it is done. An optional todo is closed when
    // it is done or dismissed. A need with no todo gives the id 0.
    readonly blockingItems: (task: number) => Effect.Effect<ReadonlyArray<number>, DatabaseError>;
    // blockingOfItem gives the ids of the todo Inbox items that block the merge of the pull request of a ready for
    // review item, oldest first. It gives none for another item, a dismissed item, and an item whose issue has no live
    // task with the pull request of the item.
    readonly blockingOfItem: (
      item: typeof ReadyItem.Type,
    ) => Effect.Effect<ReadonlyArray<number>, DatabaseError>;
    // marks tells if the todo is mandatory and if it is an after-merge todo. The need of the same kind and name in the
    // current need list of its task decides. When the list has no such need, the marks of the todo decide.
    readonly marks: (todo: typeof Todo.Type) => Effect.Effect<typeof Marks.Type, DatabaseError>;
    // openSection gives the section "# Open todos" of the Lead prompt: a line for each open todo of the Workstream.
    readonly openSection: (
      workstreamRepository: string,
      workstream: number,
    ) => Effect.Effect<string, DatabaseError>;
  }
>()("mobius/server/DeploymentTodos") {
  static readonly layer = Layer.effect(
    DeploymentTodos,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const needs = SqlSchema.findAll({
        Request: Schema.Int,
        Result: Need,
        execute: (task) => sql`
          SELECT kind, name, mandatory, after_merge AS afterMerge FROM deployment_needs
          WHERE task = ${task} ORDER BY id`,
      });

      const todosOfTask = SqlSchema.findAll({
        Request: Schema.Int,
        Result: Schema.Struct({ ...Need.fields, ...BlockingTodo.fields }),
        execute: (task) => sql`
          SELECT kind, name, mandatory, after_merge AS afterMerge, inbox_item AS inboxItem,
            done_at AS doneAt, dismissed_at AS dismissedAt
          FROM deployment_todos WHERE task = ${task} ORDER BY id`,
      });

      const liveTask = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, issue: Schema.Int }),
        Result: Schema.Struct({ id: Schema.Int, pullRequest: Schema.Int }),
        execute: (key) => sql`
          SELECT id, COALESCE(pull_request, 0) AS pullRequest FROM tasks
          WHERE repository = ${key.repository} AND issue = ${key.issue} AND state <> 'ended'`,
      });

      const openTodos = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, workstream: Schema.Int }),
        Result: OpenTodo,
        execute: (key) => sql`
          SELECT deployment_todos.id, deployment_todos.task, deployment_todos.kind, deployment_todos.name,
            deployment_todos.mandatory, deployment_todos.after_merge AS afterMerge, inbox_items.title,
            inbox_items.repository, inbox_items.workstream_repository AS workstreamRepository,
            inbox_items.pull_request AS pullRequest
          FROM inbox_items
          JOIN deployment_todos ON deployment_todos.inbox_item = inbox_items.id
          WHERE inbox_items.workstream_repository = ${key.repository}
            AND inbox_items.workstream = ${key.workstream}
            AND inbox_items.kind = 'todo' AND inbox_items.dismissed_at IS NULL
          ORDER BY inbox_items.id`,
      });

      const blockingItems = Effect.fn("DeploymentTodos.blockingItems")(function* (task: number) {
        const current = yield* needs(task);
        if (current.length === 0) {
          return [];
        }
        const todos = yield* todosOfTask(task);
        const items: Array<number> = [];
        for (const need of current) {
          if (need.afterMerge === 1) {
            continue;
          }
          const todo = todos.find((one) => one.kind === need.kind && one.name === need.name);
          if (todo === undefined) {
            items.push(0);
          } else if (todo.doneAt === null && (need.mandatory === 1 || todo.dismissedAt === null)) {
            items.push(todo.inboxItem);
          }
        }
        return items.toSorted((a, b) => a - b);
      });

      const blockingOfItem = Effect.fn("DeploymentTodos.blockingOfItem")(function* (
        item: typeof ReadyItem.Type,
      ) {
        if (item.kind !== "ready for review" || item.dismissed) {
          return [];
        }
        const [task] = yield* liveTask(item);
        if (task === undefined || task.pullRequest !== item.pullRequest) {
          return [];
        }
        return (yield* blockingItems(task.id)).filter((id) => id !== 0);
      });

      const marks = Effect.fn("DeploymentTodos.marks")(function* (todo: typeof Todo.Type) {
        const need = (yield* needs(todo.task)).find(
          (one) => one.kind === todo.kind && one.name === todo.name,
        );
        const mandatory = (need ?? todo).mandatory === 1;
        const afterMerge = (need ?? todo).afterMerge === 1;
        return { mandatory, afterMerge, text: marksText(mandatory, afterMerge) };
      });

      const openSection = Effect.fn("DeploymentTodos.openSection")(function* (
        repository: string,
        workstream: number,
      ) {
        const items = yield* openTodos({ repository, workstream });
        if (items.length === 0) {
          return "# Open todos\n\nNo todo is open.\n\n";
        }
        let text = "# Open todos\n\n";
        for (const item of items) {
          const { text: marksOfItem } = yield* marks(item);
          text += `- todo ${item.id}: ${item.title} (${marksOfItem}), PR ${eventRef(item.workstreamRepository, item.repository, item.pullRequest)}\n`;
        }
        return `${text}\n`;
      });

      return DeploymentTodos.of({
        blockingItems: (task) => database(blockingItems(task)),
        blockingOfItem: (item) => database(blockingOfItem(item)),
        marks: (todo) => database(marks(todo)),
        openSection: (repository, workstream) => database(openSection(repository, workstream)),
      });
    }),
  );
}
