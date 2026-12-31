import { Context, DateTime, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { GitHub, pullRequestBody, setPullRequestBody } from "./GitHub.ts";
import type { GitHubError, UnknownRepository } from "./GitHub.ts";
import { GoNotices } from "./GoNotices.ts";
import type { GoSocketError } from "./GoSocket.ts";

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

const todosStart = "<!-- todos -->";
const todosEnd = "<!-- /todos -->";
const screenshotsStart = "<!-- screenshots -->";

const FullNeed = Schema.Struct({
  ...Need.fields,
  path: Schema.String,
  line: Schema.Int,
  reason: Schema.String,
});

const FullTodo = Schema.Struct({
  id: Schema.Int,
  ...BlockingTodo.fields,
  kind: Schema.String,
  name: Schema.String,
  mandatory: Schema.Int,
});

const TaskRow = Schema.Struct({
  repository: Schema.String,
  issue: Schema.Int,
  workstream: Schema.Int,
  workstreamRepository: Schema.String,
});

// sectionBounds gives the position of the start marker and the position after the end marker of the section of body, or
// none when body has no such section.
const sectionBounds = (body: string, startMarker: string, endMarker: string) => {
  const end = body.indexOf(endMarker);
  if (end < 0) {
    return undefined;
  }
  const start = body.slice(0, end).lastIndexOf(startMarker);
  return start < 0 ? undefined : { start, end: end + endMarker.length };
};

// withTodos gives body with section in place of the todos section of body. Without a todos section, it puts section
// before the screenshots section, or at the end of body. With an empty section, it removes the todos section.
const withTodos = (body: string, section: string) => {
  const found = sectionBounds(body, todosStart, todosEnd);
  if (section !== "") {
    if (found !== undefined) {
      return body.slice(0, found.start) + section + body.slice(found.end);
    }
    const screenshots = body.indexOf(screenshotsStart);
    if (screenshots >= 0) {
      const head = body.slice(0, screenshots).replace(/\n+$/, "");
      return `${head === "" ? "" : `${head}\n\n`}${section}\n\n${body.slice(screenshots)}`;
    }
    const trimmed = body.replace(/\n+$/, "");
    return trimmed === "" ? section : `${trimmed}\n\n${section}`;
  }
  if (found === undefined) {
    return body;
  }
  const head = body.slice(0, found.start).replace(/\n+$/, "");
  const tail = body.slice(found.end).replace(/^\n+/, "");
  return head === "" || tail === "" ? head + tail : `${head}\n\n${tail}`;
};

const todoLine = (todo: typeof FullTodo.Type, need: typeof Need.Type) => {
  const marks = marksText(need.mandatory === 1, need.afterMerge === 1);
  if (todo.doneAt !== null) {
    return `- [x] ${todo.name} (${marks}, done)`;
  }
  if (todo.dismissedAt !== null) {
    return `- [x] ${todo.name} (${marks}, dismissed)`;
  }
  return `- [ ] ${todo.name} (${marks}, open)`;
};

const todoReason = (mandatory: number, workstream: string) =>
  `${mandatory === 1 ? "mandatory" : "optional"} · ${workstream}`;

const failureText = (error: DatabaseError | GoSocketError) =>
  error._tag === "DatabaseError" ? String(error.cause) : error.message;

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
    // addTodos adds an Inbox todo item and a deployment_todos row for each stored deployment need of the task that has
    // no todo yet. A todo exists for each (kind, name) of a task, so a later approval adds a todo only for a new need.
    // For a todo with another mandatory value than its need, it sets the value of the need on the row and on the
    // reason of its open Inbox item. A dismissed todo whose need is mandatory opens again with a new Inbox item. A done
    // todo stays done. It gives the names of the new and the opened again todos, and the text of the first failure, or
    // an empty text. After a change, it sends the open ready for review Inbox items of the task to the listeners again.
    readonly addTodos: (
      task: number,
      pullRequest: number,
    ) => Effect.Effect<{ readonly names: ReadonlyArray<string>; readonly failed: string }>;
    // writeTodos writes the todos section of the task in the description of the pull request. The section has a line
    // for each todo whose need is in the current need list of the task. It does nothing when the task has no todo, and
    // writes nothing when the description does not change.
    readonly writeTodos: (
      task: number,
      repository: string,
      pullRequest: number,
    ) => Effect.Effect<void, DatabaseError | GitHubError | UnknownRepository>;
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
      const github = yield* GitHub;
      const go = yield* GoNotices;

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

      const fullNeeds = SqlSchema.findAll({
        Request: Schema.Int,
        Result: FullNeed,
        execute: (task) => sql`
          SELECT kind, name, mandatory, after_merge AS afterMerge, path, line, reason FROM deployment_needs
          WHERE task = ${task} ORDER BY id`,
      });

      const fullTodos = SqlSchema.findAll({
        Request: Schema.Int,
        Result: FullTodo,
        execute: (task) => sql`
          SELECT id, kind, name, mandatory, inbox_item AS inboxItem, done_at AS doneAt, dismissed_at AS dismissedAt
          FROM deployment_todos WHERE task = ${task} ORDER BY id`,
      });

      const taskRow = SqlSchema.findAll({
        Request: Schema.Int,
        Result: TaskRow,
        execute: (task) => sql`
          SELECT repository, issue, workstream, workstream_repository AS workstreamRepository FROM tasks
          WHERE id = ${task}`,
      });

      const workstreamTitle = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
        Result: Schema.Struct({ title: Schema.String }),
        execute: (key) => sql`
          SELECT title FROM workstreams
          WHERE repository = ${key.repository} AND number = ${key.number} AND state = 'open'`,
      });

      const itemDismissed = SqlSchema.findAll({
        Request: Schema.Int,
        Result: Schema.Struct({ dismissed: Schema.Int }),
        execute: (id) =>
          sql`SELECT dismissed_at IS NOT NULL AS dismissed FROM inbox_items WHERE id = ${id}`,
      });

      const addItem = SqlSchema.findAll({
        Request: Schema.Struct({
          organization: Schema.String,
          repository: Schema.String,
          workstreamRepository: Schema.String,
          workstream: Schema.Int,
          issue: Schema.Int,
          pullRequest: Schema.Int,
          title: Schema.String,
          reason: Schema.String,
          text: Schema.String,
          link: Schema.String,
          time: Schema.String,
        }),
        Result: Schema.Struct({ id: Schema.Int }),
        execute: (row) => sql`
          INSERT INTO inbox_items (kind, organization, repository, workstream_repository, workstream, issue, title,
                                   reason, text, link, pull_request, time)
          VALUES ('todo', ${row.organization}, ${row.repository}, ${row.workstreamRepository}, ${row.workstream},
                  ${row.issue}, ${row.title}, ${row.reason}, ${row.text}, ${row.link}, ${row.pullRequest}, ${row.time})
          RETURNING id`,
      });

      const addTodo = SqlSchema.void({
        Request: Schema.Struct({
          task: Schema.Int,
          item: Schema.Int,
          ...FullNeed.fields,
        }),
        execute: (row) => sql`
          INSERT INTO deployment_todos (task, inbox_item, kind, name, path, line, reason, mandatory, after_merge)
          VALUES (${row.task}, ${row.item}, ${row.kind}, ${row.name}, ${row.path}, ${row.line}, ${row.reason},
                  ${row.mandatory}, ${row.afterMerge})`,
      });

      const reopenTodo = SqlSchema.void({
        Request: Schema.Struct({ mandatory: Schema.Int, item: Schema.Int, id: Schema.Int }),
        execute: (row) => sql`
          UPDATE deployment_todos SET mandatory = ${row.mandatory}, dismissed_at = NULL, inbox_item = ${row.item}
          WHERE id = ${row.id}`,
      });

      const setTodoMandatory = SqlSchema.void({
        Request: Schema.Struct({ mandatory: Schema.Int, id: Schema.Int }),
        execute: (row) =>
          sql`UPDATE deployment_todos SET mandatory = ${row.mandatory} WHERE id = ${row.id}`,
      });

      const setItemReason = SqlSchema.void({
        Request: Schema.Struct({ reason: Schema.String, id: Schema.Int }),
        execute: (row) => sql`UPDATE inbox_items SET reason = ${row.reason} WHERE id = ${row.id}`,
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

      const addNeeded = Effect.fn("DeploymentTodos.addNeeded")(function* (
        taskId: number,
        pullRequest: number,
        progress: { changed: boolean; readonly names: Array<string> },
      ) {
        const current = yield* database(fullNeeds(taskId));
        if (current.length === 0) {
          return;
        }
        const todos = [...(yield* database(fullTodos(taskId)))];
        const [task] = yield* database(taskRow(taskId));
        if (task === undefined) {
          return yield* new DatabaseError({ cause: `no task ${taskId}` });
        }
        const [workstream] = yield* database(
          workstreamTitle({ repository: task.workstreamRepository, number: task.workstream }),
        );
        const title = workstream?.title ?? "";
        for (const need of current) {
          const index = todos.findIndex((one) => one.kind === need.kind && one.name === need.name);
          const todo = todos[index];
          const reopen = todo?.dismissedAt != null && need.mandatory === 1;
          if (
            todo !== undefined &&
            (todo.doneAt !== null || (!reopen && todo.mandatory === need.mandatory))
          ) {
            continue;
          }
          const reason = todoReason(need.mandatory, title);
          let item = todo?.inboxItem ?? 0;
          if (todo === undefined || reopen) {
            const time = DateTime.formatIso(yield* DateTime.now);
            item = yield* database(
              sql.withTransaction(
                Effect.gen(function* () {
                  const [added] = yield* addItem({
                    organization: task.repository.split("/")[0] ?? "",
                    repository: task.repository,
                    workstreamRepository: task.workstreamRepository,
                    workstream: task.workstream,
                    issue: task.issue,
                    pullRequest,
                    title: need.name,
                    reason,
                    text: `${need.kind}: ${need.name}\n${need.reason}\n${need.path}:${need.line}`,
                    link: `https://github.com/${task.repository}/issues/${task.issue}`,
                    time,
                  });
                  if (added === undefined) {
                    return yield* Effect.die("the insert of an Inbox item gave no row");
                  }
                  yield* todo === undefined
                    ? addTodo({ task: taskId, item: added.id, ...need })
                    : reopenTodo({ mandatory: need.mandatory, item: added.id, id: todo.id });
                  return added.id;
                }),
              ),
            );
            progress.changed = true;
            yield* go.publishInboxItem(item);
          } else {
            const [state] = yield* database(itemDismissed(item));
            yield* database(
              sql.withTransaction(
                (state?.dismissed === 1 ? Effect.void : setItemReason({ reason, id: item })).pipe(
                  Effect.andThen(setTodoMandatory({ mandatory: need.mandatory, id: todo.id })),
                ),
              ),
            );
            progress.changed = true;
            if (state?.dismissed !== 1) {
              yield* go.publishInboxItem(item);
            }
          }
          if (todo === undefined) {
            todos.push({
              id: 0,
              inboxItem: item,
              doneAt: null,
              dismissedAt: null,
              kind: need.kind,
              name: need.name,
              mandatory: need.mandatory,
            });
          }
          if (todo === undefined || reopen) {
            progress.names.push(need.name);
          }
        }
      });

      const addTodos = Effect.fn("DeploymentTodos.addTodos")(function* (
        taskId: number,
        pullRequest: number,
      ) {
        const progress = { changed: false, names: new Array<string>() };
        const added = yield* addNeeded(taskId, pullRequest, progress).pipe(
          Effect.as(""),
          Effect.catch((error) => Effect.succeed(failureText(error))),
        );
        const published = progress.changed
          ? yield* go.publishReadyItems(taskId).pipe(
              Effect.as(""),
              Effect.catch((error) => Effect.succeed(failureText(error))),
            )
          : "";
        return {
          names: progress.names,
          failed: [added, published].filter((one) => one !== "").join("\n"),
        };
      });

      const writeTodos = Effect.fn("DeploymentTodos.writeTodos")(function* (
        taskId: number,
        repositoryName: string,
        pullRequest: number,
      ) {
        const todos = yield* database(fullTodos(taskId));
        if (todos.length === 0) {
          return;
        }
        const current = yield* database(needs(taskId));
        const lines: Array<string> = [];
        for (const todo of todos) {
          const need = current.find((one) => one.kind === todo.kind && one.name === todo.name);
          if (need !== undefined) {
            lines.push(todoLine(todo, need));
          }
        }
        const section =
          lines.length > 0
            ? `${todosStart}\n### Deployment todos\n\n${lines.join("\n")}\n${todosEnd}`
            : "";
        const repository = yield* github.repository(repositoryName);
        const body = yield* pullRequestBody(repository, pullRequest);
        const written = withTodos(body, section);
        if (written !== body) {
          yield* setPullRequestBody(repository, pullRequest, written);
        }
      });

      return DeploymentTodos.of({
        addTodos: (task, pullRequest) => addTodos(task, pullRequest),
        writeTodos: (task, repository, pullRequest) => writeTodos(task, repository, pullRequest),
        blockingItems: (task) => database(blockingItems(task)),
        blockingOfItem: (item) => database(blockingOfItem(item)),
        marks: (todo) => database(marks(todo)),
        openSection: (repository, workstream) => database(openSection(repository, workstream)),
      });
    }),
  );
}
