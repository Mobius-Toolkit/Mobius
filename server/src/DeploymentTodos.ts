import { Context, DateTime, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import type {
  CloseTodoToolRequest,
  CloseTodoToolResult,
  TodoActionResult,
} from "./api/DeploymentTodos.ts";
import {
  GitHub,
  markReadyForReview,
  pullRequest as getPullRequest,
  pullRequestBody,
  setPullRequestBody,
} from "./GitHub.ts";
import type { GitHubError, UnknownRepository } from "./GitHub.ts";
import { GoNotices } from "./GoNotices.ts";
import { Inbox } from "./Inbox.ts";
import { GoSession } from "./GoSession.ts";
import { type ChatLink, GoSocket, type GoSocketError } from "./GoSocket.ts";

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

const InboxItemRow = Schema.Struct({
  id: Schema.Int,
  kind: Schema.String,
  organization: Schema.String,
  repository: Schema.String,
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
  issue: Schema.Int,
  pullRequest: Schema.Int,
  title: Schema.String,
  dismissed: Schema.BooleanFromBit,
});

const StoredTodo = Schema.Struct({
  id: Schema.Int,
  task: Schema.Int,
  inboxItem: Schema.Int,
  kind: Schema.String,
  name: Schema.String,
  mandatory: Schema.Int,
  afterMerge: Schema.Int,
});

const LiveTaskRow = Schema.Struct({
  id: Schema.Int,
  repository: Schema.String,
  issue: Schema.Int,
  workstream: Schema.Int,
  workstreamRepository: Schema.String,
  state: Schema.String,
  pullRequest: Schema.NullOr(Schema.Int),
  approvedReview: Schema.NullOr(Schema.String),
  refusedReview: Schema.NullOr(Schema.String),
});

export type RecordedItem = Pick<
  typeof InboxItemRow.Type,
  "repository" | "workstreamRepository" | "workstream" | "issue" | "pullRequest"
>;

const openTodosReason = "Mobius merges after you close the open todos.";
const mergePausedReason = "Autopilot paused: no automatic merge.";
const mergeRetryReason = "GitHub gave a server error. Mobius tries the approval again.";

const okResult: typeof TodoActionResult.Type = { status: "ok", refused: "" };
const notFoundResult: typeof TodoActionResult.Type = { status: "not_found", refused: "" };
const refusedResult = (refused: string): typeof TodoActionResult.Type => ({
  status: "refused",
  refused,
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

export const eventRef = (workstreamRepository: string, repository: string, number: number) =>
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
    // doneTodo stores the note and the time on the todo of the open todo Inbox item id, writes the todos section, runs
    // closeTodoStep, sends the open ready for review Inbox items to the listeners again, dismisses the item, and adds
    // the todos_closed Lead event when all tasks of the Workstream are closed.
    readonly doneTodo: (
      id: number,
      note: string,
    ) => Effect.Effect<
      typeof TodoActionResult.Type,
      DatabaseError | GitHubError | UnknownRepository | GoSocketError
    >;
    // dismissTodo stores the time on the todo of the open optional todo Inbox item id, writes the todos section, runs
    // closeTodoStep, sends the open ready for review Inbox items to the listeners again, dismisses the item, and adds
    // the todos_closed Lead event when all tasks of the Workstream are closed.
    readonly dismissTodo: (
      id: number,
    ) => Effect.Effect<
      typeof TodoActionResult.Type,
      DatabaseError | GitHubError | UnknownRepository | GoSocketError
    >;
    // itemObject gives the name and the links of the object of an Inbox item for a Record: its pull request, else its
    // issue. The name and the links are empty when the item has neither.
    readonly itemObject: (item: RecordedItem) => Effect.Effect<{
      readonly name: string;
      readonly links: ReadonlyArray<typeof ChatLink.Type>;
    }>;
    // closeTodoTool closes the open todo of the Workstream of the Lead as the Owner does, with the note of the Lead.
    // It adds no todos_closed event, and adds a Record to the chat of the Inbox item.
    readonly closeTodoTool: (
      request: typeof CloseTodoToolRequest.Type,
    ) => Effect.Effect<
      typeof CloseTodoToolResult.Type,
      DatabaseError | GitHubError | UnknownRepository | GoSocketError
    >;
    // clearBlockReason removes openTodosReason, mergePausedReason or mergeRetryReason from the open ready for review
    // Inbox items of the issue of the repository.
    readonly clearBlockReason: (
      repository: string,
      issue: number,
    ) => Effect.Effect<void, DatabaseError | GoSocketError>;
  }
>()("mobius/server/DeploymentTodos") {
  static readonly layer = Layer.effect(
    DeploymentTodos,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;
      const go = yield* GoNotices;
      const inbox = yield* Inbox;
      const goSocket = yield* GoSocket;
      const goSession = yield* GoSession;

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
            yield* inbox.publishItem(item);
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
              yield* inbox.publishItem(item);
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
          ? yield* inbox.publishReadyItems(taskId).pipe(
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

      const inboxItemById = SqlSchema.findOneOption({
        Request: Schema.Int,
        Result: InboxItemRow,
        execute: (id) => sql`
          SELECT id, kind, organization, repository, workstream_repository AS workstreamRepository,
            workstream, issue, pull_request AS pullRequest, title, dismissed_at IS NOT NULL AS dismissed
          FROM inbox_items WHERE id = ${id}`,
      });

      const todoByItem = SqlSchema.findOneOption({
        Request: Schema.Int,
        Result: StoredTodo,
        execute: (item) => sql`
          SELECT id, task, inbox_item AS inboxItem, kind, name, mandatory, after_merge AS afterMerge
          FROM deployment_todos WHERE inbox_item = ${item}`,
      });

      const todoById = SqlSchema.findOneOption({
        Request: Schema.Int,
        Result: StoredTodo,
        execute: (id) => sql`
          SELECT id, task, inbox_item AS inboxItem, kind, name, mandatory, after_merge AS afterMerge
          FROM deployment_todos WHERE id = ${id}`,
      });

      const setTodoDone = SqlSchema.void({
        Request: Schema.Struct({ note: Schema.String, doneAt: Schema.String, id: Schema.Int }),
        execute: (row) => sql`
          UPDATE deployment_todos SET note = ${row.note}, done_at = ${row.doneAt} WHERE id = ${row.id}`,
      });

      const setTodoDismissed = SqlSchema.void({
        Request: Schema.Struct({ note: Schema.String, dismissedAt: Schema.String, id: Schema.Int }),
        execute: (row) => sql`
          UPDATE deployment_todos SET note = ${row.note}, dismissed_at = ${row.dismissedAt} WHERE id = ${row.id}`,
      });

      const liveTaskOfIssue = SqlSchema.findOneOption({
        Request: Schema.Struct({ repository: Schema.String, issue: Schema.Int }),
        Result: LiveTaskRow,
        execute: (key) => sql`
          SELECT id, repository, issue, workstream, workstream_repository AS workstreamRepository,
            state, pull_request AS pullRequest, approved_review AS approvedReview,
            refused_review AS refusedReview
          FROM tasks
          WHERE repository = ${key.repository} AND issue = ${key.issue} AND state <> 'ended'`,
      });

      const workstreamAutoMerge = SqlSchema.findOneOption({
        Request: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
        Result: Schema.Struct({ autoMerge: Schema.BooleanFromBit }),
        execute: (key) => sql`
          SELECT CAST(auto_merge AS BOOLEAN) AS autoMerge FROM workstreams
          WHERE repository = ${key.repository} AND number = ${key.number} AND state = 'open'`,
      });

      const hasBlockedReadyItem = SqlSchema.findOne({
        Request: Schema.Struct({ repository: Schema.String, issue: Schema.Int }),
        Result: Schema.Struct({ has: Schema.BooleanFromBit }),
        execute: (key) => sql`
          SELECT EXISTS (
            SELECT 1 FROM inbox_items
            WHERE repository = ${key.repository} AND issue = ${key.issue}
              AND kind = 'ready for review' AND dismissed_at IS NULL
              AND merge_refusal IN (${openTodosReason}, ${mergePausedReason}, ${mergeRetryReason})
          ) AS has`,
      });

      const openTodoCount = SqlSchema.findOne({
        Request: Schema.Struct({ workstreamRepository: Schema.String, workstream: Schema.Int }),
        Result: Schema.Struct({ count: Schema.Int }),
        execute: (key) => sql`
          SELECT COUNT(*) AS count FROM inbox_items
          WHERE kind = 'todo' AND workstream_repository = ${key.workstreamRepository}
            AND workstream = ${key.workstream} AND dismissed_at IS NULL`,
      });

      const workstreamTodoCloseState = SqlSchema.findOneOption({
        Request: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
        Result: Schema.Struct({
          evergreen: Schema.BooleanFromBit,
          allTasksClosed: Schema.BooleanFromBit,
          reportedFinished: Schema.BooleanFromBit,
        }),
        execute: (key) => sql`
          SELECT CAST(w.evergreen AS BOOLEAN) AS evergreen,
            CAST(((SELECT COUNT(*) FROM issues i WHERE i.workstream = w.id AND i.parent IS NULL AND json_extract(i.metadata, '$.github.bucket') IS NULL)
                  + (SELECT COUNT(*) FROM json_each(w.metadata, '$.github.buckets'))
                  + (SELECT COUNT(*) FROM json_each(w.metadata, '$.github.nested'))) > 0
            AND ((SELECT COUNT(*) FROM issues i WHERE i.workstream = w.id AND i.parent IS NULL AND json_extract(i.metadata, '$.github.bucket') IS NULL AND i.state != 'closed')
                 + (SELECT COUNT(*) FROM json_each(w.metadata, '$.github.buckets') b WHERE json_extract(b.value, '$.state') != 'closed')
                 + (SELECT COUNT(*) FROM json_each(w.metadata, '$.github.nested') n WHERE json_extract(n.value, '$.state') != 'closed')) = 0 AS BOOLEAN) AS allTasksClosed,
            CAST(w.finished_at IS NOT NULL
            AND ((SELECT COUNT(*) FROM issues i WHERE i.workstream = w.id AND i.parent IS NULL AND json_extract(i.metadata, '$.github.bucket') IS NULL)
                 + (SELECT COUNT(*) FROM json_each(w.metadata, '$.github.buckets'))
                 + (SELECT COUNT(*) FROM json_each(w.metadata, '$.github.nested'))) = 0 AS BOOLEAN) AS reportedFinished
          FROM workstreams w
          WHERE w.repository = ${key.repository} AND w.number = ${key.number}
            AND w.state = 'open' AND w.number IS NOT NULL`,
      });

      const issueTitle = SqlSchema.findOneOption({
        Request: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
        Result: Schema.Struct({ title: Schema.String }),
        execute: (key) => sql`
          SELECT title FROM issues WHERE repository = ${key.repository} AND number = ${key.number}`,
      });

      const clearBlockReason = Effect.fn("DeploymentTodos.clearBlockReason")(function* (
        repository: string,
        issue: number,
      ) {
        const { has } = yield* database(hasBlockedReadyItem({ repository, issue }));
        if (has) {
          yield* inbox.setMergeItemsLocked(repository, issue, 0, "");
        }
      });

      const closeTodoStep = Effect.fn("DeploymentTodos.closeTodoStep")(function* (
        item: typeof InboxItemRow.Type,
        todo: typeof StoredTodo.Type,
      ) {
        const step = yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              const foundTask = yield* liveTaskOfIssue(item);
              if (foundTask._tag === "None") {
                return undefined;
              }
              const task = foundTask.value;
              if (
                task.id !== todo.task ||
                task.state !== "ready_for_review" ||
                task.pullRequest === null
              ) {
                return undefined;
              }
              const current = yield* needs(task.id);
              if (
                !current.some(
                  (need) =>
                    need.afterMerge === 0 && need.kind === todo.kind && need.name === todo.name,
                )
              ) {
                return undefined;
              }
              if ((yield* blockingItems(task.id)).length > 0) {
                return undefined;
              }
              const ws = yield* workstreamAutoMerge({
                repository: task.workstreamRepository,
                number: task.workstream,
              });
              return {
                taskId: task.id,
                repository: task.repository,
                issue: task.issue,
                pullRequest: task.pullRequest,
                awaitsMerge:
                  task.approvedReview !== null && task.approvedReview !== task.refusedReview,
                mergesPullRequests: ws._tag === "Some" && ws.value.autoMerge,
              };
            }),
          ),
        );
        if (step === undefined) {
          return;
        }
        const repository = yield* github.repository(step.repository);
        const pr = yield* getPullRequest(repository, step.pullRequest);
        if (pr.state !== "open") {
          return;
        }
        if (pr.draft) {
          yield* markReadyForReview(repository, pr.node_id);
        }
        yield* clearBlockReason(step.repository, step.issue);
        if (step.awaitsMerge) {
          yield* inbox.setMergeItemsLocked(step.repository, step.issue, 1, "");
          return;
        }
        if (step.mergesPullRequests) {
          yield* go.approveWaitingTask(step.taskId);
        }
      });

      const publishReadyItemsOfTodo = Effect.fn("DeploymentTodos.publishReadyItemsOfTodo")(
        function* (item: typeof InboxItemRow.Type) {
          const [task] = yield* database(liveTask(item));
          if (task !== undefined) {
            yield* inbox.publishReadyItems(task.id);
          }
        },
      );

      const finishTodo = Effect.fn("DeploymentTodos.finishTodo")(function* (
        item: typeof InboxItemRow.Type,
        todo: typeof StoredTodo.Type,
      ) {
        yield* writeTodos(todo.task, item.repository, item.pullRequest);
        yield* closeTodoStep(item, todo);
        yield* publishReadyItemsOfTodo(item);
        yield* inbox.dismiss(item.id);
      });

      const tryAddTodosClosedEvent = Effect.fn("DeploymentTodos.tryAddTodosClosedEvent")(function* (
        item: typeof InboxItemRow.Type,
      ) {
        const { count } = yield* database(openTodoCount(item));
        if (count > 0) {
          return;
        }
        const ws = yield* database(
          workstreamTodoCloseState({
            repository: item.workstreamRepository,
            number: item.workstream,
          }),
        );
        if (ws._tag === "None") {
          return;
        }
        const { evergreen, allTasksClosed, reportedFinished } = ws.value;
        if (evergreen || (!allTasksClosed && !reportedFinished)) {
          return;
        }
        yield* goSession.leadEvent({
          workstreamRepository: item.workstreamRepository,
          workstream: item.workstream,
          repository: "",
          issue: 0,
          kind: "todos_closed",
          text: "The Owner closed the last open todo of the Workstream. All tasks of the Workstream are closed.",
          links: [],
        });
      });

      const addTodosClosedEvent = (item: typeof InboxItemRow.Type) =>
        tryAddTodosClosedEvent(item).pipe(
          Effect.catch((error) =>
            Effect.logError("todos_closed event failed").pipe(
              Effect.annotateLogs({
                workstreamRepository: item.workstreamRepository,
                workstream: item.workstream,
                error: failureText(error),
              }),
            ),
          ),
        );

      const doneTodo = Effect.fn("DeploymentTodos.doneTodo")(function* (id: number, note: string) {
        const foundItem = yield* database(inboxItemById(id));
        if (foundItem._tag === "None") {
          return notFoundResult;
        }
        const item = foundItem.value;
        if (item.kind !== "todo" || item.dismissed) {
          return refusedResult("This item is not an open todo or an open action of the Owner.");
        }
        const foundTodo = yield* database(todoByItem(id));
        if (foundTodo._tag === "None") {
          return yield* new DatabaseError({ cause: `no deployment todo for inbox item ${id}` });
        }
        const todo = foundTodo.value;
        const doneAt = DateTime.formatIso(yield* DateTime.now);
        yield* database(setTodoDone({ note, doneAt, id: todo.id }));
        yield* finishTodo(item, todo);
        yield* addTodosClosedEvent(item);
        return okResult;
      });

      const dismissTodo = Effect.fn("DeploymentTodos.dismissTodo")(function* (id: number) {
        const foundItem = yield* database(inboxItemById(id));
        if (foundItem._tag === "None") {
          return notFoundResult;
        }
        const item = foundItem.value;
        if (item.kind !== "todo" || item.dismissed) {
          return refusedResult("This item is not an open todo.");
        }
        const foundTodo = yield* database(todoByItem(id));
        if (foundTodo._tag === "None") {
          return yield* new DatabaseError({ cause: `no deployment todo for inbox item ${id}` });
        }
        const todo = foundTodo.value;
        const { mandatory } = yield* database(marks(todo));
        if (mandatory) {
          return refusedResult("A mandatory todo cannot be dismissed. Mark it as done.");
        }
        const dismissedAt = DateTime.formatIso(yield* DateTime.now);
        yield* database(setTodoDismissed({ note: "", dismissedAt, id: todo.id }));
        yield* finishTodo(item, todo);
        yield* addTodosClosedEvent(item);
        return okResult;
      });

      const itemObject = Effect.fn("DeploymentTodos.itemObject")(function* (item: RecordedItem) {
        const title = yield* issueTitle({ repository: item.repository, number: item.issue }).pipe(
          Effect.map((found) => (found._tag === "Some" ? found.value.title : "")),
          Effect.catch((cause) =>
            Effect.logWarning("read the title of an issue for a record").pipe(
              Effect.annotateLogs({
                repository: item.repository,
                issue: item.issue,
                error: String(cause),
              }),
              Effect.as(""),
            ),
          ),
        );
        if (item.pullRequest !== 0) {
          const name =
            `PR ${eventRef(item.workstreamRepository, item.repository, item.pullRequest)} ${title}`.trim();
          return {
            name,
            links: [
              {
                text: name,
                kind: "pull_request",
                repository: item.repository,
                number: item.pullRequest,
                name: "",
              },
            ],
          };
        }
        if (item.issue === 0) {
          return { name: "", links: [] };
        }
        const name =
          `${eventRef(item.workstreamRepository, item.repository, item.issue)} ${title}`.trim();
        const kind =
          item.repository === item.workstreamRepository && item.issue === item.workstream
            ? "workstream"
            : "task";
        return {
          name,
          links: [{ text: name, kind, repository: item.repository, number: item.issue, name: "" }],
        };
      });

      const closeTodoTool = Effect.fn("DeploymentTodos.closeTodoTool")(function* (
        request: typeof CloseTodoToolRequest.Type,
      ) {
        if (request.action !== "done" && request.action !== "dismiss") {
          return { text: "", refused: "action must be done or dismiss." };
        }
        if (request.note.trim() === "") {
          return { text: "", refused: "note must not be empty." };
        }
        const foundTodo = yield* database(todoById(request.todo));
        if (foundTodo._tag === "None") {
          return { text: "", refused: `No todo has the ID ${request.todo}.` };
        }
        const todo = foundTodo.value;
        const foundItem = yield* database(inboxItemById(todo.inboxItem));
        if (foundItem._tag === "None") {
          return yield* new DatabaseError({ cause: `no inbox item ${todo.inboxItem}` });
        }
        const item = foundItem.value;
        if (
          item.workstreamRepository !== request.repository ||
          item.workstream !== request.workstream
        ) {
          return {
            text: "",
            refused: `The todo ${request.todo} is not a todo of this Workstream.`,
          };
        }
        if (item.dismissed) {
          return { text: "", refused: `The todo ${request.todo} is closed.` };
        }
        const { mandatory } = yield* database(marks(todo));
        if (request.action === "dismiss" && mandatory) {
          return {
            text: "",
            refused: "A mandatory todo cannot be dismissed. Mark it as done.",
          };
        }
        const closedAt = DateTime.formatIso(yield* DateTime.now);
        const { name, links } = yield* itemObject(item);
        const text =
          request.action === "done"
            ? `The Lead marked the todo "${item.title}" of ${name} as done: ${request.note}`
            : `The Lead dismissed the todo "${item.title}" of ${name}: ${request.note}`;
        yield* database(
          request.action === "done"
            ? setTodoDone({ note: request.note, doneAt: closedAt, id: todo.id })
            : setTodoDismissed({ note: request.note, dismissedAt: closedAt, id: todo.id }),
        );
        yield* finishTodo(item, todo);
        yield* goSocket.record({
          text,
          chats: [
            {
              organization: item.organization,
              repository: item.workstreamRepository,
              workstream: item.workstream,
            },
          ],
          links,
        });
        const { count } = yield* database(
          openTodoCount({
            workstreamRepository: request.repository,
            workstream: request.workstream,
          }),
        );
        return {
          text: `Closed the todo ${todo.id}.${count === 0 ? " No todo of the Workstream is open." : ""}`,
          refused: "",
        };
      });

      return DeploymentTodos.of({
        addTodos: (task, pullRequest) => addTodos(task, pullRequest),
        writeTodos: (task, repository, pullRequest) => writeTodos(task, repository, pullRequest),
        blockingItems: (task) => database(blockingItems(task)),
        blockingOfItem: (item) => database(blockingOfItem(item)),
        marks: (todo) => database(marks(todo)),
        openSection: (repository, workstream) => database(openSection(repository, workstream)),
        doneTodo: (id, note) => doneTodo(id, note),
        dismissTodo: (id) => dismissTodo(id),
        itemObject: (item) => itemObject(item),
        closeTodoTool: (request) => closeTodoTool(request),
        clearBlockReason: (repository, issue) => clearBlockReason(repository, issue),
      });
    }),
  );
}
