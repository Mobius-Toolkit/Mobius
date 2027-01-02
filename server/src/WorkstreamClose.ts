import { Context, DateTime, Effect, Layer, Option, Predicate, Ref, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { WorkstreamRefused, type ClosureItem } from "./api/WorkstreamClose.ts";
import { CopyTree } from "./CopyTree.ts";
import { Curators } from "./Curators.ts";
import {
  closeIssue,
  closePullRequest,
  GitHub,
  issue,
  subIssues as readSubIssues,
  type GitHubError,
  type Repository,
  type UnknownRepository,
} from "./GitHub.ts";
import { GoSocket, type GoSocketError } from "./GoSocket.ts";
import { RecurringDirectories } from "./RecurringDirectories.ts";
import { IncomingEvents } from "./IncomingEvents.ts";
import { Inbox } from "./Inbox.ts";
import { IssueStarts } from "./IssueStarts.ts";
import { Trust } from "./Trust.ts";
import { TreeCheck } from "./TreeCheck.ts";
import { Workstreams } from "./Workstreams.ts";

const closedText = "Workstream closed";
const closedCompleted = "completed";
const closedNotPlanned = "not planned";
const workstreamLabel = "mobius:workstream";
const commentField = "comment";
const stateLabelsField = "state_labels";
const inboxKinds = ["question", "stopped", "lost", "ready for review", "Lead failed"];
const markLine =
  /^— (?:Lead|Coordinator|Triager|Implementer|Researcher|Reviewer|Judge|Curator|Diagnoser|Operator)(?: of .*)?$/;

const Id = Schema.Struct({ id: Schema.Int });

const WorkstreamKey = Schema.Struct({ repository: Schema.String, number: Schema.Int });

const TreeRow = Schema.Struct({
  id: Schema.Int,
  parent: Schema.NullOr(Schema.Int),
  number: Schema.Int,
  repository: Schema.String,
  state: Schema.String,
  title: Schema.String,
  kind: Schema.String,
});

const Buckets = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      number: Schema.optional(Schema.Int),
      state: Schema.String,
      title: Schema.String,
    }),
  ),
);

const issueLink = (repository: string, number: number) =>
  number === 0 ? "" : `https://github.com/${repository}/issues/${number}`;

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

const withoutMark = (body: string) =>
  body
    .split("\n")
    .filter((line) => !markLine.test(line.trim()))
    .join("\n")
    .replace(/[ \t\r\n]+$/, "");

const orderedTree = (rows: ReadonlyArray<typeof TreeRow.Type>) => {
  const children = new Map<number, Array<typeof TreeRow.Type>>();
  for (const row of rows) {
    const key = row.parent ?? 0;
    children.set(key, [...(children.get(key) ?? []), row]);
  }
  const walk = (parent: number): ReadonlyArray<typeof TreeRow.Type> =>
    (children.get(parent) ?? []).flatMap((row) => [row, ...walk(row.id)]);
  return walk(0);
};

export type CopiedTask = typeof ClosureItem.Type & {
  readonly open: boolean;
  readonly bucket: boolean;
  readonly project: boolean;
};

export type WorkstreamCloseError = DatabaseError | GoSocketError | GitHubError | UnknownRepository;

export type WorkstreamRefusedError = WorkstreamCloseError | WorkstreamRefused;

export class WorkstreamClose extends Context.Service<
  WorkstreamClose,
  {
    // closeUncopiedSubIssues closes each open sub-issue on GitHub that has no row in issues, at each depth below the
    // Workstream and below each open issue of its copied tree. A sub-issue stays open when the actor of its newest add
    // is not trusted, or when it was added at the close of the Workstream or later. It runs before closeWorkstream,
    // which sets the rows of the tree to closed, so a retry after a failed step reads the same open rows.
    readonly closeUncopiedSubIssues: (
      repository: string,
      workstream: number,
    ) => Effect.Effect<void, WorkstreamCloseError>;
    // closeWorkstream deletes the recurring tasks of the Workstream, stops its work, sets its Autopilot level to Off,
    // dismisses the Inbox items of its issues, writes their state labels, closes the open pull requests of its tasks,
    // and closes the issues below it as not planned. A nested Workstream and the issues below it stay open.
    readonly closeWorkstream: (
      repository: string,
      workstream: number,
    ) => Effect.Effect<void, WorkstreamCloseError>;
    // closeTreeIssue closes the issue on GitHub with the reason as an own write, and sets its copied row to closed.
    readonly closeTreeIssue: (
      repository: string,
      number: number,
      reason: "completed" | "not_planned",
    ) => Effect.Effect<void, WorkstreamCloseError>;
    // close closes the Workstream row with its recurring tasks, its MCP servers and its outgoing state change, removes
    // its tasks and copied tree, writes its state to GitHub, stops its work, and starts a Curator. The creator Lead gets
    // a close event with the reason. When the row is already closed and no earlier close failed, it stops.
    readonly close: (
      repository: string,
      number: number,
      reason: string,
    ) => Effect.Effect<void, WorkstreamCloseError>;
    // retryCloses runs again the close of each Workstream of the repository whose earlier close failed and that no close
    // runs now.
    readonly retryCloses: (repository: string) => Effect.Effect<void, WorkstreamCloseError>;
    // complete closes the open Workstream as completed, when it has closed sub-issues or no sub-issue after a report of
    // its Lead. It gives the title of the Workstream.
    readonly complete: (
      repository: string,
      number: number,
    ) => Effect.Effect<string, WorkstreamRefusedError>;
    // copiedTasks gives the buckets of the Workstream, and then the issues of its copied tree in the order of the tree.
    // It leaves out an issue in a repository that the Mobius App cannot read.
    readonly copiedTasks: (
      repository: Repository,
      number: number,
    ) => Effect.Effect<ReadonlyArray<CopiedTask>, DatabaseError | GitHubError>;
    // closure gives the items that closeWontDo closes, in the order of the close: the open pull requests of the tasks,
    // the open task issues, and the Workstream issue last.
    readonly closure: (
      repository: string,
      number: number,
    ) => Effect.Effect<ReadonlyArray<typeof ClosureItem.Type>, WorkstreamRefusedError>;
    // closeWontDo closes the open Workstream and the items of closure as "won't do", also when the Workstream has open
    // issues. It gives the title of the Workstream.
    readonly closeWontDo: (
      repository: string,
      number: number,
    ) => Effect.Effect<string, WorkstreamRefusedError>;
    // closing gives the Workstreams whose close runs, which the Workstream list hides.
    readonly closing: Effect.Effect<
      ReadonlyArray<{ readonly repository: string; readonly number: number }>
    >;
  }
>()("mobius/server/WorkstreamClose") {
  static readonly layer = Layer.effect(
    WorkstreamClose,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;
      const goSocket = yield* GoSocket;
      const recurringDirectories = yield* RecurringDirectories;
      const inbox = yield* Inbox;
      const issueStarts = yield* IssueStarts;
      const incomingEvents = yield* IncomingEvents;
      const treeCheck = yield* TreeCheck;
      const trust = yield* Trust;
      const workstreams = yield* Workstreams;
      const copyTree = yield* CopyTree;
      const curators = yield* Curators;
      const running = yield* Ref.make<
        ReadonlyArray<{ readonly repository: string; readonly number: number }>
      >([]);

      const listTree = SqlSchema.findAll({
        Request: WorkstreamKey,
        Result: TreeRow,
        execute: (row) => sql`
          SELECT i.id, i.parent, coalesce(i.number, 0) AS number, i.repository, i.state, i.title, i.kind
          FROM issues i
          JOIN workstreams w ON w.id = i.workstream
          WHERE w.repository = ${row.repository} AND w.number = ${row.number}
          ORDER BY i.number, i.id`,
      });

      const listTaskPullRequests = SqlSchema.findAll({
        Request: WorkstreamKey,
        Result: Schema.Struct({ repository: Schema.String, pullRequest: Schema.Int }),
        execute: (row) => sql`
          SELECT repository, CAST(pull_request AS INTEGER) AS pullRequest FROM tasks
          WHERE workstream_repository = ${row.repository} AND workstream = ${row.number}
            AND pull_request IS NOT NULL
          ORDER BY id`,
      });

      const newestComment = SqlSchema.findAll({
        Request: WorkstreamKey,
        Result: Schema.Struct({ status: Schema.String, text: Schema.NullOr(Schema.String) }),
        execute: (row) => sql`
          SELECT status, text FROM outgoing_changes
          WHERE repository = ${row.repository} AND number = ${row.number}
            AND field IN ('comment', 'question')
          ORDER BY id DESC LIMIT 1`,
      });

      const getOpenWorkstream = SqlSchema.findAll({
        Request: WorkstreamKey,
        Result: Schema.Struct({ title: Schema.String, finished: Schema.BooleanFromBit }),
        execute: (row) => sql`
          SELECT title, finished_at IS NOT NULL AS finished FROM workstreams
          WHERE repository = ${row.repository} AND number = ${row.number} AND state = 'open'`,
      });

      const getBuckets = SqlSchema.findAll({
        Request: WorkstreamKey,
        Result: Schema.Struct({ buckets: Schema.String }),
        execute: (row) => sql`
          SELECT CAST(coalesce(json_extract(metadata, '$.github.buckets'), '[]') AS TEXT) AS buckets
          FROM workstreams WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      const countOpenTodos = SqlSchema.findAll({
        Request: WorkstreamKey,
        Result: Schema.Struct({ count: Schema.Int }),
        execute: (row) => sql`
          SELECT COUNT(*) AS count FROM inbox_items
          WHERE kind = 'todo' AND workstream_repository = ${row.repository}
            AND workstream = ${row.number} AND dismissed_at IS NULL`,
      });

      const isClosePending = SqlSchema.findAll({
        Request: WorkstreamKey,
        Result: Id,
        execute: (row) => sql`
          SELECT id FROM workstreams
          WHERE repository = ${row.repository} AND number = ${row.number} AND close_pending != 0`,
      });

      const listClosePending = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String }),
        Result: Schema.Struct({ number: Schema.Int }),
        execute: (row) => sql`
          SELECT CAST(number AS INTEGER) AS number FROM workstreams
          WHERE repository = ${row.repository} AND close_pending != 0 AND number IS NOT NULL
          ORDER BY number`,
      });

      const clearClosePending = SqlSchema.void({
        Request: WorkstreamKey,
        execute: (row) => sql`
          UPDATE workstreams SET close_pending = 0
          WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      const addChange = SqlSchema.findOne({
        Request: Schema.Struct({
          repository: Schema.String,
          number: Schema.Int,
          field: Schema.String,
          text: Schema.NullOr(Schema.String),
          at: Schema.String,
        }),
        Result: Id,
        execute: (row) => sql`
          INSERT INTO outgoing_changes (integration, repository, number, field, text, status, created_at)
          VALUES ('github', ${row.repository}, ${row.number}, ${row.field}, ${row.text}, 'pending', ${row.at})
          RETURNING id`,
      });

      const deleteOwnWrite = SqlSchema.void({
        Request: Id,
        execute: (row) => sql`DELETE FROM own_writes WHERE id = ${row.id}`,
      });

      const listRecurringTasks = SqlSchema.findAll({
        Request: WorkstreamKey,
        Result: Id,
        execute: (row) => sql`
          SELECT id FROM recurring_tasks
          WHERE repository = ${row.repository} AND workstream = ${row.number}
          ORDER BY id`,
      });

      const deleteRecurringTaskRuns = SqlSchema.void({
        Request: WorkstreamKey,
        execute: (row) => sql`
          DELETE FROM recurring_task_runs
          WHERE recurring_task IN (
            SELECT id FROM recurring_tasks
            WHERE repository = ${row.repository} AND workstream = ${row.number})`,
      });

      const deleteWorkstreamRecurringTasks = SqlSchema.void({
        Request: WorkstreamKey,
        execute: (row) => sql`
          DELETE FROM recurring_tasks
          WHERE repository = ${row.repository} AND workstream = ${row.number}`,
      });

      const deleteRecurringTasks = Effect.fn("WorkstreamClose.deleteRecurringTasks")(function* (
        repository: string,
        workstream: number,
      ) {
        const key = { repository, number: workstream };
        const ids = yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              const found = yield* listRecurringTasks(key);
              yield* deleteRecurringTaskRuns(key);
              yield* deleteWorkstreamRecurringTasks(key);
              return found.map((row) => row.id);
            }),
          ),
        );
        yield* recurringDirectories.remove(ids);
      });

      const named = Effect.fn("WorkstreamClose.named")(function* (name: string, from: Repository) {
        if (name.toLowerCase() === from.fullName.toLowerCase()) {
          return Option.some(from);
        }
        return yield* github.repository(name).pipe(
          Effect.map(Option.some),
          Effect.catchTag("UnknownRepository", () => Effect.succeed(Option.none())),
        );
      });

      const sendNow = Effect.fn("WorkstreamClose.sendNow")(function* (
        repository: string,
        number: number,
        field: string,
        text: string | null,
      ) {
        const created = yield* database(
          Effect.gen(function* () {
            const at = DateTime.formatIso(yield* DateTime.now);
            return yield* addChange({ repository, number, field, text, at });
          }),
        );
        yield* goSocket.sendOutgoing(repository, created.id);
      });

      // postCommentOnce adds no comment when the newest comment change of the item is pending or sent and has the same
      // text. A step that runs again after a failure thus makes no second comment.
      const postCommentOnce = Effect.fn("WorkstreamClose.postCommentOnce")(function* (
        repository: string,
        number: number,
        text: string,
      ) {
        const [newest] = yield* database(newestComment({ repository, number }));
        if (
          newest !== undefined &&
          newest.status !== "refused" &&
          withoutMark(newest.text ?? "") === withoutMark(text)
        ) {
          return;
        }
        yield* sendNow(repository, number, commentField, text);
      });

      const closeTreeIssue = Effect.fn("WorkstreamClose.closeTreeIssue")(function* (
        repository: Repository,
        number: number,
        reason: "completed" | "not_planned",
      ) {
        const ownWrite = yield* incomingEvents.addOwnWrite(
          repository.fullName,
          number,
          "state",
          "",
          "closed",
        );
        yield* closeIssue(repository, number, reason).pipe(
          Effect.tapError(() => database(deleteOwnWrite({ id: ownWrite }))),
        );
        yield* goSocket.setCopiedIssueState(repository.fullName, number, "closed");
      });

      const closeBelowWorkstream = Effect.fn("WorkstreamClose.closeBelowWorkstream")(function* (
        source: Repository,
        number: number,
        open: boolean,
      ) {
        yield* inbox.dismissIssueItems(source.fullName, number, inboxKinds);
        yield* issueStarts.clearStart(source.fullName, number);
        yield* sendNow(source.fullName, number, stateLabelsField, null);
        if (!open) {
          return;
        }
        const current = yield* issue(source, number);
        if (Option.isNone(current) || current.value.state !== "open") {
          return;
        }
        yield* postCommentOnce(source.fullName, number, closedText);
        yield* closeTreeIssue(source, number, "not_planned");
      });

      // walkTasks calls visit for each issue of the tree of the Workstream, depth first in the order of the tree. An
      // issue in a repository that the App cannot read, the issues below it, and an issue with no number are no tasks.
      const walkTasks = Effect.fn("WorkstreamClose.walkTasks")(function* (
        repository: Repository,
        workstream: number,
        visit: (
          source: Repository,
          found: typeof TreeRow.Type,
        ) => Effect.Effect<void, WorkstreamCloseError>,
      ) {
        const rows = orderedTree(
          yield* database(listTree({ repository: repository.fullName, number: workstream })),
        );
        const skipped = new Set<number>();
        for (const row of rows) {
          const source = yield* named(row.repository, repository);
          if (Option.isNone(source) || (row.parent !== null && skipped.has(row.parent))) {
            skipped.add(row.id);
            continue;
          }
          if (row.number === 0) {
            continue;
          }
          yield* visit(source.value, row);
        }
      });

      const closeSubIssuesOf = Effect.fn("WorkstreamClose.closeSubIssuesOf")(function* (
        repository: Repository,
        workstream: number,
        closedAt: DateTime.DateTime,
        from: Repository,
        parent: number,
      ): Effect.fn.Return<void, WorkstreamCloseError> {
        const subIssues = yield* treeCheck.addedSubIssues(
          repository.fullName,
          workstream,
          from.fullName,
          parent,
        );
        for (const sub of subIssues) {
          const createdAt = DateTime.make(sub.createdAt);
          if (
            Option.isNone(createdAt) ||
            !DateTime.isLessThan(createdAt.value, closedAt) ||
            !(sub.byApp || trust.trustedUser(sub.actor))
          ) {
            continue;
          }
          const source = yield* named(sub.repository, from);
          if (Option.isNone(source)) {
            continue;
          }
          yield* closeSubIssuesOf(repository, workstream, closedAt, source.value, sub.number);
          yield* closeBelowWorkstream(source.value, sub.number, true);
        }
      });

      const closeUncopiedSubIssues = Effect.fn("WorkstreamClose.closeUncopiedSubIssues")(function* (
        repositoryName: string,
        workstream: number,
      ) {
        const repository = yield* github.repository(repositoryName);
        const found = yield* issue(repository, workstream);
        const closedAt =
          Option.flatMap(found, (data) => Option.fromNullishOr(data.closed_at)).pipe(
            Option.flatMap(DateTime.make),
            Option.getOrUndefined,
          ) ?? (yield* DateTime.now);
        yield* closeSubIssuesOf(repository, workstream, closedAt, repository, workstream);
        yield* walkTasks(repository, workstream, (source, row) =>
          row.state === "open"
            ? closeSubIssuesOf(repository, workstream, closedAt, source, row.number)
            : Effect.void,
        );
      });

      const closeWorkstream = Effect.fn("WorkstreamClose.closeWorkstream")(function* (
        repositoryName: string,
        workstream: number,
      ) {
        const repository = yield* github.repository(repositoryName);
        yield* deleteRecurringTasks(repositoryName, workstream);
        yield* goSocket.stopWorkstream(repositoryName, workstream);
        // The row of workstreams stays after the close, so a reopened Workstream starts with the level Off.
        yield* workstreams.setLevel(repositoryName, workstream, "off");
        yield* inbox.dismissIssueItems(repositoryName, workstream, inboxKinds);
        yield* sendNow(repositoryName, workstream, stateLabelsField, null);
        const pullRequests = yield* database(
          listTaskPullRequests({ repository: repositoryName, number: workstream }),
        );
        for (const row of pullRequests) {
          const source = yield* github.repository(row.repository);
          const pullRequest = yield* issue(source, row.pullRequest);
          if (Option.isNone(pullRequest) || pullRequest.value.state !== "open") {
            continue;
          }
          yield* postCommentOnce(row.repository, row.pullRequest, closedText);
          yield* closePullRequest(source, row.pullRequest);
        }
        yield* walkTasks(repository, workstream, (source, row) =>
          closeBelowWorkstream(source, row.number, row.state === "open"),
        );
      });

      const setClosing = Effect.fn("WorkstreamClose.setClosing")(function* (
        repository: string,
        number: number,
        on: boolean,
      ) {
        yield* Ref.update(running, (list) =>
          on
            ? [...list, { repository, number }]
            : list.filter((found) => found.repository !== repository || found.number !== number),
        );
        yield* goSocket.publishWorkstreams.pipe(Effect.ignore);
      });

      const whileClosing = <A, E, R>(
        repository: string,
        number: number,
        effect: Effect.Effect<A, E, R>,
      ) =>
        Effect.acquireUseRelease(
          setClosing(repository, number, true),
          () => effect,
          () => setClosing(repository, number, false),
        );

      const closeRow = Effect.fn("WorkstreamClose.closeRow")(function* (
        repository: string,
        number: number,
        reason: string,
        stateChange: boolean,
      ) {
        const row = yield* copyTree.closeRow(repository, number, stateChange);
        if (!row.closed) {
          return row;
        }
        yield* recurringDirectories.remove(row.recurring);
        if (row.creator !== 0) {
          yield* goSocket.creatorClosed(repository, number, row.creator, row.title, reason);
        }
        return row;
      });

      const startCurator = Effect.fn("WorkstreamClose.startCurator")(function* (
        repository: string,
      ) {
        yield* curators
          .start(repository)
          .pipe(
            Effect.catch((error) => Effect.logWarning(`start a Curator of ${repository}`, error)),
          );
      });

      const finishClose = Effect.fn("WorkstreamClose.finishClose")(function* (
        repository: string,
        number: number,
      ) {
        yield* closeWorkstream(repository, number);
        yield* copyTree.removeClosedTree(repository, number);
        yield* goSocket.publishWorkstreams;
        yield* database(clearClosePending({ repository, number }));
        yield* startCurator(repository);
      });

      const close = Effect.fn("WorkstreamClose.close")(function* (
        repository: string,
        number: number,
        reason: string,
      ) {
        const row = yield* closeRow(repository, number, reason, true);
        if (!row.closed) {
          const pending = yield* database(isClosePending({ repository, number }));
          if (pending.length === 0) {
            return;
          }
        } else {
          yield* goSocket.publishWorkstreams;
          yield* goSocket.sendOutgoing(repository, row.changeId);
        }
        yield* closeUncopiedSubIssues(repository, number);
        yield* finishClose(repository, number);
      });

      const retryCloses = Effect.fn("WorkstreamClose.retryCloses")(function* (repository: string) {
        const pending = yield* database(listClosePending({ repository }));
        for (const { number } of pending) {
          const now = yield* Ref.get(running);
          if (now.some((found) => found.repository === repository && found.number === number)) {
            continue;
          }
          yield* close(repository, number, "");
        }
      });

      const openWorkstream = Effect.fn("WorkstreamClose.openWorkstream")(function* (
        repository: Repository,
        number: number,
      ) {
        const found = yield* issue(repository, number);
        const open = Option.filter(
          found,
          (data) =>
            data.state === "open" &&
            data.labels.some(
              (label) => (Predicate.isString(label) ? label : label.name) === workstreamLabel,
            ),
        );
        if (Option.isNone(open)) {
          return yield* new WorkstreamRefused({ message: "The issue is not an open Workstream." });
        }
        return open.value;
      });

      const complete = Effect.fn("WorkstreamClose.complete")(function* (
        repositoryName: string,
        number: number,
      ) {
        const repository = yield* github.repository(repositoryName);
        const key = { repository: repository.fullName, number };
        const [stored] = yield* database(getOpenWorkstream(key));
        if (stored === undefined) {
          return yield* new WorkstreamRefused({ message: "The issue is not an open Workstream." });
        }
        const found = yield* openWorkstream(repository, number);
        const tasks = yield* readSubIssues(repository, number);
        if (tasks.length === 0) {
          if (!stored.finished) {
            return yield* new WorkstreamRefused({
              message: "The Workstream has no task, and its Lead did not report it as finished.",
            });
          }
        } else if (tasks.some((task) => task.state !== "closed")) {
          return yield* new WorkstreamRefused({ message: "A task of the Workstream is open." });
        }
        const [todos] = yield* database(countOpenTodos(key));
        const count = todos?.count ?? 0;
        if (count > 0) {
          return yield* new WorkstreamRefused({
            message:
              count === 1
                ? "The Workstream has 1 open todo."
                : `The Workstream has ${count} open todos.`,
          });
        }
        yield* Effect.uninterruptible(
          whileClosing(
            repository.fullName,
            number,
            close(repository.fullName, number, closedCompleted),
          ),
        );
        return found.title;
      });

      const copiedTasks = Effect.fn("WorkstreamClose.copiedTasks")(function* (
        repository: Repository,
        number: number,
      ) {
        const key = { repository: repository.fullName, number };
        const [rows, stored] = yield* database(
          sql.withTransaction(Effect.all([listTree(key), getBuckets(key)])),
        );
        const tree = orderedTree(rows);
        const buckets = yield* database(Schema.decodeEffect(Buckets)(stored[0]?.buckets ?? "[]"));
        const tasks: Array<CopiedTask> = buckets.map((bucket) => ({
          pullRequest: false,
          repository: repository.fullName,
          number: bucket.number ?? 0,
          title: bucket.title,
          url: issueLink(repository.fullName, bucket.number ?? 0),
          open: bucket.state === "open",
          bucket: true,
          project: false,
        }));
        for (const row of tree) {
          if (row.number === 0) {
            continue;
          }
          const source = yield* named(row.repository, repository);
          if (Option.isNone(source)) {
            continue;
          }
          tasks.push({
            pullRequest: false,
            repository: source.value.fullName,
            number: row.number,
            title: row.title,
            url: issueLink(source.value.fullName, row.number),
            open: row.state === "open",
            bucket: false,
            project: row.kind === "project",
          });
        }
        return tasks;
      });

      const closure = Effect.fn("WorkstreamClose.closure")(function* (
        repositoryName: string,
        number: number,
      ) {
        const repository = yield* github.repository(repositoryName);
        const key = { repository: repository.fullName, number };
        const [copied] = yield* database(getOpenWorkstream(key));
        if (copied === undefined) {
          return yield* new WorkstreamRefused({ message: "The issue is not an open Workstream." });
        }
        const tasks = yield* copiedTasks(repository, number);
        const pullRequests = yield* database(listTaskPullRequests(key));
        const items: Array<typeof ClosureItem.Type> = [];
        const seen = new Set<string>();
        for (const row of pullRequests) {
          const name = `${row.repository}#${row.pullRequest}`;
          if (seen.has(name)) {
            continue;
          }
          seen.add(name);
          const source = yield* github.repository(row.repository);
          const found = yield* issue(source, row.pullRequest);
          if (Option.isSome(found) && found.value.state === "open") {
            items.push({
              pullRequest: true,
              repository: row.repository,
              number: row.pullRequest,
              title: found.value.title,
              url: found.value.html_url,
            });
          }
        }
        for (const task of tasks) {
          if (task.open) {
            items.push({
              pullRequest: false,
              repository: task.repository,
              number: task.number,
              title: task.title,
              url: task.url,
            });
          }
        }
        items.push({
          pullRequest: false,
          repository: repository.fullName,
          number,
          title: copied.title,
          url: issueLink(repository.fullName, number),
        });
        return items;
      });

      const closeWontDo = Effect.fn("WorkstreamClose.closeWontDo")(function* (
        repositoryName: string,
        number: number,
      ) {
        const repository = yield* github.repository(repositoryName);
        const found = yield* openWorkstream(repository, number);
        yield* Effect.uninterruptible(
          whileClosing(
            repository.fullName,
            number,
            Effect.gen(function* () {
              yield* goSocket.stopWorkstream(repository.fullName, number);
              const items = yield* closure(repository.fullName, number);
              for (const item of items) {
                const source = yield* github.repository(item.repository);
                const workstream =
                  item.repository === repository.fullName
                    ? `#${number}`
                    : `${repository.fullName}#${number}`;
                yield* postCommentOnce(
                  source.fullName,
                  item.number,
                  `The Workstream ${workstream} closed as "won't do".`,
                );
                if (item.pullRequest) {
                  yield* closePullRequest(source, item.number);
                } else if (item.repository === repository.fullName && item.number === number) {
                  yield* incomingEvents.addOwnWrite(
                    repository.fullName,
                    number,
                    "state",
                    "",
                    "closed",
                  );
                  yield* closeIssue(source, item.number, "not_planned");
                } else {
                  yield* closeTreeIssue(source, item.number, "not_planned");
                }
              }
              const row = yield* closeRow(repository.fullName, number, closedNotPlanned, false);
              if (row.closed) {
                yield* goSocket.publishWorkstreams;
              }
              yield* finishClose(repository.fullName, number);
            }),
          ),
        );
        return found.title;
      });

      return WorkstreamClose.of({
        close,
        retryCloses,
        complete,
        copiedTasks,
        closure,
        closeWontDo,
        closing: Ref.get(running),
        closeUncopiedSubIssues,
        closeWorkstream,
        closeTreeIssue: Effect.fn("WorkstreamClose.closeTreeIssueOf")(function* (
          repository: string,
          number: number,
          reason: "completed" | "not_planned",
        ) {
          yield* closeTreeIssue(yield* github.repository(repository), number, reason);
        }),
      });
    }),
  );
}
