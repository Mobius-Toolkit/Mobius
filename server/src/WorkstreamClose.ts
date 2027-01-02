import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import {
  closeIssue,
  closePullRequest,
  GitHub,
  issue,
  type GitHubError,
  type Repository,
  type UnknownRepository,
} from "./GitHub.ts";
import { GoSocket, type GoSocketError } from "./GoSocket.ts";
import { IncomingEvents } from "./IncomingEvents.ts";
import { Inbox } from "./Inbox.ts";
import { IssueStarts } from "./IssueStarts.ts";
import { Trust } from "./Trust.ts";
import { TreeCheck } from "./TreeCheck.ts";
import { Workstreams } from "./Workstreams.ts";

const closedText = "Workstream closed";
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
});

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

export type WorkstreamCloseError = DatabaseError | GoSocketError | GitHubError | UnknownRepository;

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
  }
>()("mobius/server/WorkstreamClose") {
  static readonly layer = Layer.effect(
    WorkstreamClose,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;
      const goSocket = yield* GoSocket;
      const inbox = yield* Inbox;
      const issueStarts = yield* IssueStarts;
      const incomingEvents = yield* IncomingEvents;
      const treeCheck = yield* TreeCheck;
      const trust = yield* Trust;
      const workstreams = yield* Workstreams;

      const listTree = SqlSchema.findAll({
        Request: WorkstreamKey,
        Result: TreeRow,
        execute: (row) => sql`
          SELECT i.id, i.parent, coalesce(i.number, 0) AS number, i.repository, i.state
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
        yield* goSocket.removeRecurringDirs(ids);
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

      return WorkstreamClose.of({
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
