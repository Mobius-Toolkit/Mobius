import { Context, Cron, DateTime, Effect, Layer, Option, Result, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import type { RecurringTaskView } from "./api/Recurring.ts";
import { eventRef } from "./DeploymentTodos.ts";
import { GoRoles } from "./GoRoles.ts";
import { GoSession } from "./GoSession.ts";
import { type ChatLink, GoSocket, type GoSocketError } from "./GoSocket.ts";
import { RecurringDirectories, type RecurringDirectoryFailed } from "./RecurringDirectories.ts";

const nameLimit = 60;
const runLimit = 20;
const overlapReason = "the earlier event is not delivered yet";

// RecurringRefused tells why a request changes nothing. reason is the text of a wrong cron expression.
export class RecurringRefused extends Schema.TaggedError<RecurringRefused>()("RecurringRefused", {
  failure: Schema.Literals(["no_task", "pending", "no_workstream", "empty_text", "cron"]),
  reason: Schema.String,
}) {}

const refuse = (failure: RecurringRefused["failure"], reason = "") =>
  new RecurringRefused({ failure, reason });

export interface OwnerRecord {
  readonly repository: string;
  readonly workstream: number;
  readonly text: string;
  readonly links: ReadonlyArray<typeof ChatLink.Type>;
}

const TaskRow = Schema.Struct({
  id: Schema.Int,
  repository: Schema.String,
  workstream: Schema.Int,
  cron: Schema.String,
  text: Schema.String,
  project: Schema.NullOr(Schema.Int),
  paused: Schema.Int,
  checkedAt: Schema.String,
  event: Schema.NullOr(Schema.Int),
});

type TaskRow = typeof TaskRow.Type;

const RunRow = Schema.Struct({ time: Schema.String, result: Schema.String, reason: Schema.String });

const TaskKey = Schema.Struct({
  id: Schema.Int,
  repository: Schema.String,
  workstream: Schema.Int,
});

const WorkstreamKey = Schema.Struct({ repository: Schema.String, workstream: Schema.Int });

const Fields = Schema.Struct({
  cron: Schema.String,
  text: Schema.String,
  project: Schema.NullOr(Schema.Int),
});

const taskColumns =
  "id, repository, workstream, cron, text, project, paused, checked_at AS checkedAt, event";

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

const pad2 = (value: number) => String(value).padStart(2, "0");

// formatTime gives the time as the events name it: YYYY-MM-DD HH:MM UTC.
const formatTime = (time: DateTime.Utc) => {
  const parts = DateTime.toPartsUtc(time);
  return `${String(parts.year).padStart(4, "0")}-${pad2(parts.month)}-${pad2(parts.day)} ${pad2(parts.hour)}:${pad2(parts.minute)} UTC`;
};

// storedTime gives the UTC time with no trailing zeros in its fraction, as the Go server writes the times of a row.
const storedTime = (time: DateTime.Utc) => DateTime.formatIso(time).replace(/\.?0+Z$/, "Z");

const quote = (text: string) => {
  const lines = text.split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  return lines.map((line) => `> ${line}`).join("\n");
};

// recurringName gives the first line of the text, cut to nameLimit characters with "…" at the end when it is longer.
const recurringName = (text: string) => {
  const line = (text.trim().split("\n")[0] ?? "").trim();
  const characters = [...line];
  return characters.length <= nameLimit ? line : `${characters.slice(0, nameLimit).join("")}…`;
};

const recurringLink = (name: string, id: number): typeof ChatLink.Type => ({
  text: name,
  kind: "recurring",
  repository: "",
  number: id,
  name: "",
});

const parseCron = Effect.fn("Recurring.parseCron")(function* (expression: string) {
  if (expression.startsWith("TZ=") || expression.startsWith("CRON_TZ=")) {
    return yield* refuse("cron", "the time zone is the local time zone of the server");
  }
  if (expression.startsWith("@")) {
    return yield* refuse("cron", `parser does not accept descriptors: ${expression}`);
  }
  const fields = expression
    .trim()
    .split(/\s+/)
    .filter((field) => field !== "");
  if (fields.length !== 5) {
    return yield* refuse("cron", `expected exactly 5 fields, found ${fields.length}`);
  }
  const parsed = Cron.parse(expression, DateTime.zoneMakeLocal());
  if (Result.isFailure(parsed)) {
    return yield* refuse("cron", parsed.failure.message);
  }
  return parsed.success;
});

// nextCronTime gives the first time of the cron expression after the time, in the local time zone. It gives none for an
// expression that has no time in the next years.
const nextCronTime = Effect.fn("Recurring.nextCronTime")(function* (
  expression: string,
  after: DateTime.Utc,
) {
  const schedule = yield* parseCron(expression);
  return yield* Effect.try({
    try: () => Cron.next(schedule, DateTime.toEpochMillis(after)),
    catch: () => undefined,
  }).pipe(Effect.option);
});

type Failure = DatabaseError | GoSocketError | RecurringRefused;

export class Recurring extends Context.Service<
  Recurring,
  {
    readonly list: (
      repository: string,
      workstream: number,
    ) => Effect.Effect<ReadonlyArray<typeof RecurringTaskView.Type>, Failure>;
    // add adds a recurring task to an open Workstream of the local copy. Its first time is the first cron time after now.
    // A project of 0 gives a task with no Project.
    readonly add: (
      repository: string,
      workstream: number,
      cron: string,
      text: string,
      project: number,
    ) => Effect.Effect<typeof RecurringTaskView.Type, Failure>;
    // update changes the cron expression, the text and the Project of a recurring task. A new cron expression gives no
    // event for a time before the change.
    readonly update: (
      repository: string,
      workstream: number,
      id: number,
      cron: string,
      text: string,
      project: number,
    ) => Effect.Effect<typeof RecurringTaskView.Type, Failure>;
    // remove deletes a recurring task, its history and its directory.
    readonly remove: (
      repository: string,
      workstream: number,
      id: number,
    ) => Effect.Effect<void, DatabaseError | RecurringRefused>;
    // ownerSetPaused pauses or resumes a recurring task for the Owner. A task that already has the state changes nothing
    // and gives no Lead event and no record. Else the Lead gets the quiet event recurring_change.
    readonly ownerSetPaused: (
      repository: string,
      workstream: number,
      id: number,
      paused: boolean,
    ) => Effect.Effect<
      { readonly task: typeof RecurringTaskView.Type; readonly record: OwnerRecord | null },
      Failure
    >;
    readonly ownerRemove: (
      repository: string,
      workstream: number,
      id: number,
    ) => Effect.Effect<OwnerRecord, Failure>;
    // ownerRun gives the Lead the event of a recurring task now, also for a paused task. The next scheduled time and the
    // pause do not change. It fails, and adds no event and no history row, when the earlier event of the task is not
    // delivered yet.
    readonly ownerRun: (
      repository: string,
      workstream: number,
      id: number,
    ) => Effect.Effect<
      { readonly task: typeof RecurringTaskView.Type; readonly record: OwnerRecord },
      Failure | RecurringDirectoryFailed
    >;
    // nextTimes gives the next n times of the cron expression after now.
    readonly nextTimes: (
      expression: string,
      n: number,
    ) => Effect.Effect<ReadonlyArray<string>, GoSocketError | RecurringRefused>;
    readonly check: (cron: string, text: string) => Effect.Effect<void, RecurringRefused>;
    readonly directory: (id: number) => Effect.Effect<string, RecurringDirectoryFailed>;
    // run gives each recurring task that is not paused and has a cron time since its last check one Lead event. A task
    // whose earlier event is not delivered gets a skipped time instead. A failed task does not stop the others.
    readonly run: Effect.Effect<void, DatabaseError>;
  }
>()("mobius/server/Recurring") {
  static readonly layer = Layer.effect(
    Recurring,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const goRoles = yield* GoRoles;
      const goSession = yield* GoSession;
      const goSocket = yield* GoSocket;
      const directories = yield* RecurringDirectories;

      const listTasks = SqlSchema.findAll({
        Request: WorkstreamKey,
        Result: TaskRow,
        execute: (key) => sql`
          SELECT ${sql.unsafe(taskColumns)} FROM recurring_tasks
          WHERE repository = ${key.repository} AND workstream = ${key.workstream}
          ORDER BY id`,
      });

      const findTask = SqlSchema.findOneOption({
        Request: TaskKey,
        Result: TaskRow,
        execute: (key) => sql`
          SELECT ${sql.unsafe(taskColumns)} FROM recurring_tasks
          WHERE id = ${key.id} AND repository = ${key.repository} AND workstream = ${key.workstream}`,
      });

      const listOpenTasks = SqlSchema.findAll({
        Request: Schema.Void,
        Result: TaskRow,
        execute: () => sql`
          SELECT t.id, t.repository, t.workstream, t.cron, t.text, t.project, t.paused,
                 t.checked_at AS checkedAt, t.event
          FROM recurring_tasks t
          JOIN workstreams w ON w.repository = t.repository AND w.number = t.workstream AND w.state = 'open'
          WHERE t.paused = 0
          ORDER BY t.id`,
      });

      const listRuns = SqlSchema.findAll({
        Request: Schema.Int,
        Result: RunRow,
        execute: (id) => sql`
          SELECT time, result, reason FROM recurring_task_runs
          WHERE recurring_task = ${id}
          ORDER BY id DESC`,
      });

      const findTitle = SqlSchema.findOneOption({
        Request: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
        Result: Schema.Struct({ title: Schema.String }),
        execute: (key) => sql`
          SELECT title FROM issues WHERE repository = ${key.repository} AND number = ${key.number}`,
      });

      const isOpenWorkstream = SqlSchema.findOne({
        Request: WorkstreamKey,
        Result: Schema.Struct({ open: Schema.Int }),
        execute: (key) => sql`
          SELECT EXISTS (
            SELECT 1 FROM workstreams
            WHERE repository = ${key.repository} AND number = ${key.workstream} AND state = 'open'
          ) AS open`,
      });

      const isUndelivered = SqlSchema.findOne({
        Request: Schema.Int,
        Result: Schema.Struct({ pending: Schema.Int }),
        execute: (id) => sql`
          SELECT EXISTS (SELECT 1 FROM lead_events WHERE id = ${id} AND delivered_at IS NULL) AS pending`,
      });

      const isUnchanged = SqlSchema.findOne({
        Request: Schema.Struct({ id: Schema.Int, cron: Schema.String, checkedAt: Schema.String }),
        Result: Schema.Struct({ unchanged: Schema.Int }),
        execute: (task) => sql`
          SELECT EXISTS (
            SELECT 1 FROM recurring_tasks
            WHERE id = ${task.id} AND cron = ${task.cron} AND checked_at = ${task.checkedAt} AND paused = 0
          ) AS unchanged`,
      });

      const insertTask = SqlSchema.findOne({
        Request: Schema.Struct({
          repository: Schema.String,
          workstream: Schema.Int,
          ...Fields.fields,
          checkedAt: Schema.String,
        }),
        Result: TaskRow,
        execute: (row) => sql`
          INSERT INTO recurring_tasks (repository, workstream, cron, text, project, checked_at)
          VALUES (${row.repository}, ${row.workstream}, ${row.cron}, ${row.text}, ${row.project}, ${row.checkedAt})
          RETURNING ${sql.unsafe(taskColumns)}`,
      });

      const changeTask = SqlSchema.findOneOption({
        Request: Schema.Struct({
          ...TaskKey.fields,
          ...Fields.fields,
          checkedAt: Schema.String,
        }),
        Result: TaskRow,
        execute: (row) => sql`
          UPDATE recurring_tasks
          SET checked_at = CASE WHEN cron != ${row.cron} THEN ${row.checkedAt} ELSE checked_at END,
              cron = ${row.cron}, text = ${row.text}, project = ${row.project}
          WHERE id = ${row.id} AND repository = ${row.repository} AND workstream = ${row.workstream}
          RETURNING ${sql.unsafe(taskColumns)}`,
      });

      const changePaused = SqlSchema.findOneOption({
        Request: Schema.Struct({
          ...TaskKey.fields,
          paused: Schema.Int,
          checkedAt: Schema.String,
        }),
        Result: TaskRow,
        execute: (row) => sql`
          UPDATE recurring_tasks
          SET paused = ${row.paused}, checked_at = ${row.checkedAt}
          WHERE id = ${row.id} AND repository = ${row.repository} AND workstream = ${row.workstream}
          RETURNING ${sql.unsafe(taskColumns)}`,
      });

      const deleteTask = SqlSchema.findAll({
        Request: TaskKey,
        Result: Schema.Struct({ id: Schema.Int }),
        execute: (key) => sql`
          DELETE FROM recurring_tasks
          WHERE id = ${key.id} AND repository = ${key.repository} AND workstream = ${key.workstream}
          RETURNING id`,
      });

      const deleteRuns = SqlSchema.void({
        Request: Schema.Int,
        execute: (id) => sql`DELETE FROM recurring_task_runs WHERE recurring_task = ${id}`,
      });

      const setEvent = SqlSchema.findAll({
        Request: Schema.Struct({ ...TaskKey.fields, event: Schema.Int }),
        Result: Schema.Struct({ id: Schema.Int }),
        execute: (row) => sql`
          UPDATE recurring_tasks SET event = ${row.event}
          WHERE id = ${row.id} AND repository = ${row.repository} AND workstream = ${row.workstream}
          RETURNING id`,
      });

      // The row changes only when the task still has the cron expression and the check time that the step read, and is
      // not paused. Else a person changed the task during the step.
      const advanceTask = SqlSchema.findAll({
        Request: Schema.Struct({
          id: Schema.Int,
          cron: Schema.String,
          readCheckedAt: Schema.String,
          checkedAt: Schema.String,
          event: Schema.NullOr(Schema.Int),
        }),
        Result: Schema.Struct({ id: Schema.Int }),
        execute: (row) => sql`
          UPDATE recurring_tasks SET checked_at = ${row.checkedAt}, event = coalesce(${row.event}, event)
          WHERE id = ${row.id} AND cron = ${row.cron} AND checked_at = ${row.readCheckedAt} AND paused = 0
          RETURNING id`,
      });

      const addRun = SqlSchema.void({
        Request: Schema.Struct({
          task: Schema.Int,
          time: Schema.String,
          result: Schema.String,
          reason: Schema.String,
        }),
        execute: (run) => sql`
          INSERT INTO recurring_task_runs (recurring_task, time, result, reason)
          VALUES (${run.task}, ${run.time}, ${run.result}, ${run.reason})`,
      });

      const trimRuns = SqlSchema.void({
        Request: Schema.Int,
        execute: (task) => sql`
          DELETE FROM recurring_task_runs
          WHERE recurring_task = ${task}
            AND id NOT IN (
              SELECT newest.id FROM recurring_task_runs AS newest
              WHERE newest.recurring_task = ${task} ORDER BY newest.id DESC LIMIT ${runLimit})`,
      });

      const publish = (repository: string, workstream: number) =>
        goSocket.publishRecurringTasks(repository, workstream);

      // projectTitle gives the title of the issue in the local copy, or an empty title when the copy has no such issue.
      const projectTitle = Effect.fn("Recurring.projectTitle")(function* (
        repository: string,
        number: number,
      ) {
        const found = yield* database(findTitle({ repository, number }));
        return Option.match(found, { onNone: () => "", onSome: (row) => row.title });
      });

      // inProject gives " in the Project #n title" for a task with a Project, and the link of "#n title", or an empty
      // text and no link.
      const inProject = Effect.fn("Recurring.inProject")(function* (row: TaskRow) {
        if (row.project === null) {
          return { text: "", links: [] as ReadonlyArray<typeof ChatLink.Type> };
        }
        const title = yield* projectTitle(row.repository, row.project);
        const name = `${eventRef(row.repository, row.repository, row.project)} ${title}`.trim();
        return {
          text: ` in the Project ${name}`,
          links: [
            {
              text: name,
              kind: "task",
              repository: row.repository,
              number: row.project,
              name: "",
            },
          ],
        };
      });

      const view = Effect.fn("Recurring.view")(function* (row: TaskRow) {
        const paused = row.paused !== 0;
        const title = row.project === null ? "" : yield* projectTitle(row.repository, row.project);
        const now = yield* goRoles.now;
        const next = paused ? Option.none() : yield* nextCronTime(row.cron, now);
        const runs = yield* database(listRuns(row.id));
        return {
          id: row.id,
          cron: row.cron,
          text: row.text,
          project: row.project ?? 0,
          projectTitle: title,
          paused,
          next: Option.match(next, {
            onNone: () => null,
            onSome: (time) => DateTime.formatIso(DateTime.makeUnsafe(time)),
          }),
          runs,
        } satisfies typeof RecurringTaskView.Type;
      });

      const check = Effect.fn("Recurring.check")(function* (cron: string, text: string) {
        yield* parseCron(cron);
        if (text.trim() === "") {
          return yield* refuse("empty_text");
        }
      });

      const time = goRoles.now;

      const list = Effect.fn("Recurring.list")(function* (repository: string, workstream: number) {
        const rows = yield* database(listTasks({ repository, workstream }));
        return yield* Effect.forEach(rows, view);
      });

      const add = Effect.fn("Recurring.add")(function* (
        repository: string,
        workstream: number,
        cron: string,
        text: string,
        project: number,
      ) {
        yield* check(cron, text);
        const open = yield* database(isOpenWorkstream({ repository, workstream }));
        if (open.open === 0) {
          return yield* refuse("no_workstream");
        }
        const row = yield* database(
          insertTask({
            repository,
            workstream,
            cron,
            text,
            project: project === 0 ? null : project,
            checkedAt: storedTime(yield* time),
          }),
        );
        yield* publish(repository, workstream);
        return yield* view(row);
      });

      const update = Effect.fn("Recurring.update")(function* (
        repository: string,
        workstream: number,
        id: number,
        cron: string,
        text: string,
        project: number,
      ) {
        yield* check(cron, text);
        const row = yield* database(
          changeTask({
            id,
            repository,
            workstream,
            cron,
            text,
            project: project === 0 ? null : project,
            checkedAt: storedTime(yield* time),
          }),
        );
        if (Option.isNone(row)) {
          return yield* refuse("no_task");
        }
        yield* publish(repository, workstream);
        return yield* view(row.value);
      });

      const remove = Effect.fn("Recurring.remove")(function* (
        repository: string,
        workstream: number,
        id: number,
      ) {
        const deleted = yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              const found = yield* deleteTask({ id, repository, workstream });
              if (found.length === 0) {
                return false;
              }
              yield* deleteRuns(id);
              return true;
            }),
          ),
        );
        if (!deleted) {
          return yield* refuse("no_task");
        }
        yield* directories.remove([id]);
        yield* publish(repository, workstream);
      });

      const setPaused = Effect.fn("Recurring.setPaused")(function* (
        repository: string,
        workstream: number,
        id: number,
        paused: boolean,
      ) {
        const row = yield* database(
          changePaused({
            id,
            repository,
            workstream,
            paused: paused ? 1 : 0,
            checkedAt: storedTime(yield* time),
          }),
        );
        if (Option.isNone(row)) {
          return yield* refuse("no_task");
        }
        yield* publish(repository, workstream);
        return yield* view(row.value);
      });

      const getTask = Effect.fn("Recurring.getTask")(function* (
        repository: string,
        workstream: number,
        id: number,
      ) {
        const row = yield* database(findTask({ id, repository, workstream }));
        if (Option.isNone(row)) {
          return yield* refuse("no_task");
        }
        return row.value;
      });

      const record = (task: TaskRow, verb: string): OwnerRecord => {
        const name = recurringName(task.text);
        const sentence = `You ${verb} the recurring task ${name}`;
        return {
          repository: task.repository,
          workstream: task.workstream,
          text: sentence.endsWith(".") ? sentence : `${sentence}.`,
          links: [recurringLink(name, task.id)],
        };
      };

      const addChange = Effect.fn("Recurring.addChange")(function* (task: TaskRow, verb: string) {
        const name = recurringName(task.text);
        const text = `${formatTime(yield* time)} the Owner ${verb} the recurring task ${name} \`${task.cron}\`:\n\n${quote(task.text)}\n\nId of the recurring task: ${task.id}`;
        yield* goSession.leadEvent({
          workstreamRepository: task.repository,
          workstream: task.workstream,
          repository: "",
          issue: 0,
          kind: "recurring_change",
          text,
          links: [recurringLink(name, task.id)],
        });
      });

      const ownerSetPaused = Effect.fn("Recurring.ownerSetPaused")(function* (
        repository: string,
        workstream: number,
        id: number,
        paused: boolean,
      ) {
        const row = yield* getTask(repository, workstream, id);
        if ((row.paused !== 0) === paused) {
          return { task: yield* view(row), record: null };
        }
        const task = yield* setPaused(repository, workstream, id, paused);
        const verb = paused ? "paused" : "resumed";
        yield* addChange(row, verb);
        return { task, record: record(row, verb) };
      });

      const ownerRemove = Effect.fn("Recurring.ownerRemove")(function* (
        repository: string,
        workstream: number,
        id: number,
      ) {
        const row = yield* getTask(repository, workstream, id);
        yield* remove(repository, workstream, id);
        yield* addChange(row, "deleted");
        return record(row, "deleted");
      });

      const ownerRun = Effect.fn("Recurring.ownerRun")(function* (
        repository: string,
        workstream: number,
        id: number,
      ) {
        const row = yield* getTask(repository, workstream, id);
        if (row.event !== null) {
          const pending = yield* database(isUndelivered(row.event));
          if (pending.pending !== 0) {
            return yield* refuse("pending");
          }
        }
        const now = yield* time;
        const at = storedTime(now);
        const project = yield* inProject(row);
        const directory = yield* directories.text(row.id);
        const name = recurringName(row.text);
        const text = `${formatTime(now)} the Owner started the recurring task ${name} \`${row.cron}\`${project.text} by hand:\n\n${quote(row.text)}\n\nId of the recurring task: ${row.id}\n\n${directory}`;
        const eventId = yield* goSession.leadEventId({
          workstreamRepository: repository,
          workstream,
          repository: "",
          issue: 0,
          kind: "recurring",
          text,
          at,
          links: [recurringLink(name, row.id), ...project.links],
        });
        yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              const set = yield* setEvent({ id, repository, workstream, event: eventId });
              if (set.length === 0) {
                return yield* refuse("no_task");
              }
              yield* addRun({ task: id, time: at, result: "manual", reason: "" });
              yield* trimRuns(id);
            }),
          ),
        );
        yield* publish(repository, workstream);
        return { task: yield* view(row), record: record(row, "started") };
      });

      const nextTimes = Effect.fn("Recurring.nextTimes")(function* (expression: string, n: number) {
        const times: Array<string> = [];
        let after = yield* goRoles.now;
        for (let index = 0; index < n; index++) {
          const next = yield* nextCronTime(expression, after);
          if (Option.isNone(next)) {
            break;
          }
          after = DateTime.makeUnsafe(next.value);
          times.push(DateTime.formatIso(after));
        }
        return times;
      });

      const runTask = Effect.fn("Recurring.runTask")(function* (task: TaskRow) {
        const now = yield* time;
        const checked = DateTime.make(task.checkedAt);
        if (Option.isNone(checked)) {
          return yield* Effect.logWarning("a recurring task has a wrong check time").pipe(
            Effect.annotateLogs({ id: task.id, checkedAt: task.checkedAt }),
          );
        }
        const next = yield* nextCronTime(task.cron, DateTime.toUtc(checked.value));
        if (Option.isNone(next) || next.value.getTime() > DateTime.toEpochMillis(now)) {
          return;
        }
        const at = storedTime(now);
        const pending =
          task.event === null ? false : (yield* database(isUndelivered(task.event))).pending !== 0;
        const advance = {
          id: task.id,
          cron: task.cron,
          readCheckedAt: task.checkedAt,
          checkedAt: at,
        };
        let event: number | null = null;
        let result = "event";
        let reason = "";
        if (pending) {
          result = "skipped";
          reason = overlapReason;
        } else {
          const unchanged = yield* database(
            isUnchanged({ id: task.id, cron: task.cron, checkedAt: task.checkedAt }),
          );
          if (unchanged.unchanged === 0) {
            return;
          }
          const project = yield* inProject(task);
          const directory = yield* directories.text(task.id);
          const name = recurringName(task.text);
          const text = `${formatTime(now)} recurring task ${name} \`${task.cron}\`${project.text}:\n\n${quote(task.text)}\n\nId of the recurring task: ${task.id}\n\n${directory}`;
          event = yield* goSession.leadEventId({
            workstreamRepository: task.repository,
            workstream: task.workstream,
            repository: "",
            issue: 0,
            kind: "recurring",
            text,
            at,
            links: [recurringLink(name, task.id), ...project.links],
          });
        }
        const added = yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              const advanced = yield* advanceTask({ ...advance, event });
              if (advanced.length === 0) {
                return false;
              }
              yield* addRun({ task: task.id, time: at, result, reason });
              yield* trimRuns(task.id);
              return true;
            }),
          ),
        );
        if (added) {
          yield* publish(task.repository, task.workstream);
        }
      });

      const run = Effect.gen(function* () {
        const tasks = yield* database(listOpenTasks(undefined));
        yield* Effect.forEach(
          tasks,
          (task) =>
            runTask(task).pipe(
              Effect.catch((error) =>
                Effect.logWarning("run a recurring task").pipe(
                  Effect.annotateLogs({ id: task.id, error: String(error) }),
                ),
              ),
            ),
          { discard: true },
        );
      });

      return Recurring.of({
        list,
        add,
        update,
        remove,
        ownerSetPaused,
        ownerRemove,
        ownerRun,
        nextTimes,
        check,
        directory: directories.text,
        run,
      });
    }),
  );
}
