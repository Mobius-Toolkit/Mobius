import { Context, DateTime, Effect, Layer, Option, Schema, Semaphore } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import {
  addComment,
  addLabel,
  GitHub,
  type GitHubError,
  issue as githubIssue,
  issueComments,
  refusedByGitHub,
  removeLabel,
  replyToReviewComment,
  type Repository,
  resolveReviewThread,
  reviewComments,
  reviewThreads,
  updateComment,
} from "./GitHub.ts";
import { CopyState } from "./CopyState.ts";
import { IncomingEvents } from "./IncomingEvents.ts";
import { GoNotices } from "./GoNotices.ts";
import { GoSocket, type GoSocketError } from "./GoSocket.ts";

const commentField = "comment";
const questionField = "question";
const replyField = "reply";
const replyResolveField = "reply_resolve";
const reviewCommentField = "review_comment";
const reviewCommentEditField = "review_comment_edit";
const approvalCommentField = "approval_comment";
const createField = "create";
const readyForReviewKind = "ready for review";
const readyLabel = "mobius:ready";
const triageLabel = "mobius:triage";

const settingLabels: Record<string, string> = {
  autopilot: "mobius:autopilot",
  auto_merge: "mobius:auto-merge",
  evergreen: "mobius:evergreen",
  maintenance: "mobius:maintenance",
  skills: "mobius:skills",
};

// fieldsOfGo are the fields that the send of a change with no issue leaves to Go.
const fieldsOfGo = new Set([
  "parent",
  createField,
  "state_labels",
  "workstream",
  "state",
  "title",
  "body",
]);

// writeMarkerPrefix starts the hidden marker that ends each comment of an outgoing change. The marker holds the id of
// the row, so a send again finds a comment that GitHub already has.
const writeMarkerPrefix = "<!-- mobius:write ";
const writeMarker = (id: number) => `${writeMarkerPrefix}${id} -->`;

// commentLimit is the greatest length of a comment that GitHub takes, in characters.
const commentLimit = 65_535;

const markLine =
  /^— (?:Lead|Coordinator|Triager|Implementer|Researcher|Reviewer|Judge|Curator|Diagnoser|Operator)(?: of .*)?$/;

const withoutMark = (body: string) =>
  body
    .split("\n")
    .filter((line) => !markLine.test(line.trim()))
    .join("\n")
    .replace(/[ \t\r\n]+$/, "");

const tail = (text: string, count: number) => {
  const characters = Array.from(text);
  return characters.slice(Math.max(0, characters.length - count)).join("");
};

const appLogin = (slug: string) => `${slug}[bot]`;

const GraphQlRefusal = Schema.Struct({
  errors: Schema.NonEmptyArray(Schema.Struct({ type: Schema.optional(Schema.String) })),
});

// permanentRefusal tells whether the error is a 4xx answer of GitHub that is not a rate limit, or a GraphQL error of the
// type FORBIDDEN or NOT_FOUND. A call that got such an answer fails again. A GraphQL rate limit, a timeout and an error
// with no type can pass, so they are no permanent refusal.
const permanentRefusal = (error: GitHubError) =>
  Option.match(Schema.decodeUnknownOption(GraphQlRefusal)(error.cause), {
    onNone: () => refusedByGitHub(error),
    onSome: ({ errors }) => errors[0].type === "FORBIDDEN" || errors[0].type === "NOT_FOUND",
  });

const hasLabel = (
  issue: { readonly labels: ReadonlyArray<string | { readonly name?: string }> },
  label: string,
) => issue.labels.some((found) => (typeof found === "string" ? found : found.name) === label);

const Change = Schema.Struct({
  id: Schema.Int,
  repository: Schema.String,
  number: Schema.NullOr(Schema.Int),
  replyTo: Schema.NullOr(Schema.Int),
  field: Schema.String,
  text: Schema.NullOr(Schema.String),
  status: Schema.String,
  tried: Schema.Int,
  issue: Schema.NullOr(Schema.Int),
  workstream: Schema.NullOr(Schema.Int),
  createdAt: Schema.String,
});
type Change = typeof Change.Type;

const Id = Schema.Struct({ id: Schema.Int });

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

const itemOf = (change: Change) =>
  change.issue !== null
    ? `issue:${change.issue}`
    : change.number !== null
      ? `number:${change.number}`
      : `workstream:${change.workstream ?? 0}`;

const isReply = (change: Change) =>
  change.field === replyField || change.field === replyResolveField;

export type OutgoingError = DatabaseError | GoSocketError;

export class OutgoingChanges extends Context.Service<
  OutgoingChanges,
  {
    // A repository that the Mobius App cannot reach keeps its changes pending.
    // sendNow sends the outgoing change id after its caller added it. It first sends each older pending change of the
    // same item in order, because a change that stays pending holds the later changes. A poll can send the row before
    // sendNow locks the item, so the send reads the row again under the lock and reads the comments of a change that a
    // send tried. The row stays pending when an older change stays pending or when GitHub fails. Only a failed read or
    // write of the database is an error.
    readonly sendNow: (repository: string, id: number) => Effect.Effect<void, OutgoingError>;
    // sendAll sends each pending outgoing change of the repository in the order of the rows. A change that stays
    // pending holds the later changes of its item. A send that fails logs the error and leaves the change pending.
    // An item that another send holds waits for the next poll. Only a failed read of the list is an error.
    readonly sendAll: (repository: string) => Effect.Effect<void, OutgoingError>;
    // sendPending sends the pending changes of the issue or pull request number in the order of the rows, and stops
    // at the first change that stays pending.
    readonly sendPending: (
      repository: string,
      number: number,
    ) => Effect.Effect<void, OutgoingError>;
    // sendIssueCreateNow sends the create change of the issue row while it holds the lock of the item. When the row
    // keeps no number and still exists, it sets awaits_number in the same lock, so a later poll sends one issue_created
    // event when it fills the number.
    readonly sendIssueCreateNow: (
      repository: string,
      issue: number,
      create: number,
    ) => Effect.Effect<void, OutgoingError>;
    // postComment adds a comment on the issue or the pull request number as an outgoing change, and sends it at once.
    readonly postComment: (
      repository: string,
      number: number,
      text: string,
    ) => Effect.Effect<void, OutgoingError>;
    // postCommentOnce is postComment, but it adds no row when the newest comment change of the item is pending or sent
    // and has the same text. A step that runs again after a failure thus makes no second comment.
    readonly postCommentOnce: (
      repository: string,
      number: number,
      text: string,
    ) => Effect.Effect<void, OutgoingError>;
    // linkSentApproval gives the newest ready for review Inbox item of the task the URL of the approval comment of the
    // task, when the comment is on GitHub. A poll can send the comment before the approval adds the item.
    readonly linkSentApproval: (task: number) => Effect.Effect<void, DatabaseError>;
  }
>()("mobius/server/OutgoingChanges") {
  static readonly layer = Layer.effect(
    OutgoingChanges,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;
      const goSocket = yield* GoSocket;
      const notices = yield* GoNotices;
      const events = yield* IncomingEvents;
      const copy = yield* CopyState;
      const locks = new Map<string, Semaphore.Semaphore>();

      const lockOf = (repository: string, item: string) => {
        const key = `${repository}:${item}`;
        const found = locks.get(key);
        if (found !== undefined) {
          return found;
        }
        const made = Semaphore.makeUnsafe(1);
        locks.set(key, made);
        return made;
      };

      const changeColumns = sql`id, repository, number, reply_to AS replyTo, field, text, status, tried, issue, workstream, created_at AS createdAt`;

      const findChange = SqlSchema.findAll({
        Request: Id,
        Result: Change,
        execute: ({ id }) => sql`SELECT ${changeColumns} FROM outgoing_changes WHERE id = ${id}`,
      });

      const listPending = SqlSchema.findAll({
        Request: Schema.String,
        Result: Change,
        execute: (repository) => sql`SELECT ${changeColumns} FROM outgoing_changes
          WHERE repository = ${repository} AND status = 'pending' ORDER BY id`,
      });

      const newestComment = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
        Result: Change,
        execute: (row) => sql`SELECT ${changeColumns} FROM outgoing_changes
          WHERE repository = ${row.repository} AND number = ${row.number} AND field IN ('comment', 'question')
          ORDER BY id DESC LIMIT 1`,
      });

      const addChange = SqlSchema.findAll({
        Request: Schema.Struct({
          repository: Schema.String,
          number: Schema.Int,
          text: Schema.String,
          at: Schema.String,
        }),
        Result: Id,
        execute: (row) => sql`
          INSERT INTO outgoing_changes (integration, repository, number, field, text, status, created_at)
          VALUES ('github', ${row.repository}, ${row.number}, ${commentField}, ${row.text}, 'pending', ${row.at})
          RETURNING id`,
      });

      const setStatus = SqlSchema.void({
        Request: Schema.Struct({ status: Schema.String, id: Schema.Int }),
        execute: (row) =>
          sql`UPDATE outgoing_changes SET status = ${row.status} WHERE id = ${row.id}`,
      });

      const setTried = SqlSchema.void({
        Request: Id,
        execute: ({ id }) => sql`UPDATE outgoing_changes SET tried = 1 WHERE id = ${id}`,
      });

      const setReviewCommentOfPullRequest = SqlSchema.void({
        Request: Schema.Struct({
          comment: Schema.Int,
          repository: Schema.String,
          pullRequest: Schema.NullOr(Schema.Int),
        }),
        execute: (row) => sql`UPDATE tasks SET review_comment = ${row.comment}
          WHERE id = (SELECT t.id FROM tasks t WHERE t.repository = ${row.repository}
                        AND t.pull_request = ${row.pullRequest} ORDER BY t.id DESC LIMIT 1)`,
      });

      const setQuestionComment = SqlSchema.void({
        Request: Schema.Struct({
          comment: Schema.Int,
          repository: Schema.String,
          issue: Schema.NullOr(Schema.Int),
          since: Schema.String,
        }),
        execute: (row) => sql`UPDATE inbox_items
          SET metadata = json_set(metadata, '$.github.question', CAST(${row.comment} AS INTEGER))
          WHERE id = (
            SELECT oldest.id FROM inbox_items AS oldest
            WHERE oldest.repository = ${row.repository} AND oldest.issue = CAST(${row.issue} AS INTEGER)
              AND oldest.kind = 'question' AND julianday(oldest.time) >= julianday(CAST(${row.since} AS TEXT))
            ORDER BY julianday(oldest.time), oldest.id LIMIT 1)`,
      });

      const TaskRow = Schema.Struct({
        id: Schema.Int,
        repository: Schema.String,
        issue: Schema.Int,
        approvedAgainChange: Schema.NullOr(Schema.Int),
        approvedAgainComment: Schema.NullOr(Schema.String),
        reviewComment: Schema.NullOr(Schema.Int),
      });

      const newestTaskOfPullRequest = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, pullRequest: Schema.Int }),
        Result: TaskRow,
        execute: (row) => sql`
          SELECT id, repository, issue, approved_again_change AS approvedAgainChange,
                 approved_again_comment AS approvedAgainComment, review_comment AS reviewComment
          FROM tasks WHERE repository = ${row.repository} AND pull_request = ${row.pullRequest}
          ORDER BY id DESC LIMIT 1`,
      });

      const findTask = SqlSchema.findAll({
        Request: Id,
        Result: TaskRow,
        execute: ({ id }) => sql`
          SELECT id, repository, issue, approved_again_change AS approvedAgainChange,
                 approved_again_comment AS approvedAgainComment, review_comment AS reviewComment
          FROM tasks WHERE id = ${id}`,
      });

      const setApprovedAgainComment = SqlSchema.void({
        Request: Schema.Struct({ url: Schema.String, id: Schema.Int }),
        execute: (row) =>
          sql`UPDATE tasks SET approved_again_comment = ${row.url} WHERE id = ${row.id}`,
      });

      const clearReviewComment = SqlSchema.void({
        Request: Id,
        execute: ({ id }) => sql`UPDATE tasks SET review_comment = NULL WHERE id = ${id}`,
      });

      const ReportItem = Schema.Struct({
        id: Schema.Int,
        reportLink: Schema.String,
        fresh: Schema.BooleanFromBit,
      });

      const newestReportItem = SqlSchema.findAll({
        Request: Schema.Struct({
          repository: Schema.String,
          issue: Schema.Int,
          notBefore: Schema.NullOr(Schema.String),
        }),
        Result: ReportItem,
        execute: (row) => sql`
          SELECT id, report_link AS reportLink,
                 CAST(${row.notBefore} IS NULL OR julianday(time) >= julianday(${row.notBefore}) AS BOOLEAN) AS fresh
          FROM inbox_items
          WHERE repository = ${row.repository} AND issue = ${row.issue} AND kind = ${readyForReviewKind}
          ORDER BY id DESC LIMIT 1`,
      });

      const setReportLink = SqlSchema.void({
        Request: Schema.Struct({ url: Schema.String, id: Schema.Int }),
        execute: (row) => sql`UPDATE inbox_items SET report_link = ${row.url} WHERE id = ${row.id}`,
      });

      const HasNumber = Schema.Struct({ number: Schema.NullOr(Schema.Int) });

      const issueNumber = SqlSchema.findAll({
        Request: Id,
        Result: HasNumber,
        execute: ({ id }) => sql`SELECT number FROM issues WHERE id = ${id}`,
      });

      const setAwaitsNumber = SqlSchema.void({
        Request: Id,
        execute: ({ id }) => sql`UPDATE issues
          SET metadata = json_set(metadata, '$.mobius.awaits_number', json('true'))
          WHERE id = ${id} AND number IS NULL`,
      });

      const deleteOwnWrite = SqlSchema.void({
        Request: Id,
        execute: ({ id }) => sql`DELETE FROM own_writes WHERE id = ${id}`,
      });

      const Settings = Schema.Struct({
        autopilot: Schema.BooleanFromBit,
        auto_merge: Schema.BooleanFromBit,
        evergreen: Schema.BooleanFromBit,
        maintenance: Schema.BooleanFromBit,
        skills: Schema.BooleanFromBit,
      });

      const workstreamSettings = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
        Result: Settings,
        execute: (row) => sql`SELECT autopilot, auto_merge, evergreen, maintenance, skills
          FROM workstreams WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      const Triage = Schema.Struct({ triage: Schema.BooleanFromBit });

      const issueTriage = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
        Result: Triage,
        execute: (row) => sql`SELECT triage FROM issues
          WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      const sentStatus = SqlSchema.findAll({
        Request: Id,
        Result: Schema.Struct({ status: Schema.String }),
        execute: ({ id }) => sql`SELECT status FROM outgoing_changes WHERE id = ${id}`,
      });

      const pendingOfItem = Effect.fn("OutgoingChanges.pendingOfItem")(function* (change: Change) {
        const pending = yield* database(listPending(change.repository));
        return pending.filter((other) => itemOf(other) === itemOf(change));
      });

      const refuse = (change: Change) => database(setStatus({ status: "refused", id: change.id }));

      // failed handles the error of the read or the send of the change. A permanent refusal marks the change refused.
      // Any other error leaves it pending for the next poll. It tells if the change stays pending.
      const failed = Effect.fn("OutgoingChanges.failed")(function* (
        repository: Repository,
        change: Change,
        error: GitHubError,
      ) {
        yield* Effect.logWarning("the write of an outgoing change failed").pipe(
          Effect.annotateLogs({
            field: change.field,
            repository: repository.fullName,
            number: change.number ?? 0,
            error: String(error),
          }),
        );
        if (!permanentRefusal(error)) {
          return true;
        }
        yield* refuse(change);
        return false;
      });

      const resolveThread = Effect.fn("OutgoingChanges.resolveThread")(function* (
        repository: Repository,
        number: number,
        root: number,
      ) {
        const threads = yield* reviewThreads(repository, number);
        const found = threads.find((thread) => thread.comment === root && !thread.resolved);
        if (found !== undefined) {
          yield* resolveReviewThread(repository, found.id);
        }
      });

      // findWrittenComment gives the id and the URL of the comment of the Mobius App that holds the marker of the
      // change, if GitHub has one.
      const findWrittenComment = Effect.fn("OutgoingChanges.findWrittenComment")(function* (
        repository: Repository,
        change: Change,
      ) {
        const marker = writeMarker(change.id);
        const app = appLogin(repository.appSlug).toLowerCase();
        const number = change.number ?? 0;
        const comments = isReply(change)
          ? yield* reviewComments(repository, number)
          : yield* issueComments(repository, number);
        const found = comments.find(
          (comment) =>
            (comment.user?.login ?? "").toLowerCase() === app &&
            (comment.body ?? "").includes(marker),
        );
        return found === undefined
          ? Option.none()
          : Option.some({ id: Number(found.id), url: found.html_url });
      });

      // linkReport stores the url as the report link of the newest ready for review Inbox item of the task, when the
      // item is not older than notBefore. It gives the id of the changed item, or none when the task has no such item
      // or the item has the link.
      const linkReport = Effect.fn("OutgoingChanges.linkReport")(function* (
        task: typeof TaskRow.Type,
        url: string,
        notBefore: string | null,
      ) {
        const [item] = yield* newestReportItem({
          repository: task.repository,
          issue: task.issue,
          notBefore,
        });
        if (item === undefined || !item.fresh || item.reportLink === url) {
          return Option.none<number>();
        }
        yield* setReportLink({ url, id: item.id });
        return Option.some(item.id);
      });

      // linkApproval stores the URL of the approval comment of the change on the task that waits for it, and as the
      // report link of the ready for review Inbox item that the approval added after it added the change. It gives the
      // id of the changed item, or none when the change is not the newest approval comment of the task, or when the
      // item is gone.
      const linkApproval = Effect.fn("OutgoingChanges.linkApproval")(function* (
        change: Change,
        url: string,
      ) {
        const [task] = yield* newestTaskOfPullRequest({
          repository: change.repository,
          pullRequest: change.number ?? 0,
        });
        if (task === undefined || task.approvedAgainChange !== change.id) {
          return Option.none<number>();
        }
        yield* setApprovedAgainComment({ url, id: task.id });
        return yield* linkReport(task, url, change.createdAt);
      });

      // finish marks the change sent. In the same transaction, a review_comment stores the id of its comment, a
      // question stores the id of its comment in its Inbox item, and an approval_comment stores its URL.
      const finish = Effect.fn("OutgoingChanges.finish")(function* (
        change: Change,
        comment: number,
        url: string,
      ) {
        const item = yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              let linked = Option.none<number>();
              if (change.field === reviewCommentField) {
                yield* setReviewCommentOfPullRequest({
                  comment,
                  repository: change.repository,
                  pullRequest: change.number,
                });
              } else if (change.field === questionField) {
                yield* setQuestionComment({
                  comment,
                  repository: change.repository,
                  issue: change.number,
                  since: change.createdAt,
                });
              } else if (change.field === approvalCommentField) {
                linked = yield* linkApproval(change, url);
              }
              yield* setStatus({ status: "sent", id: change.id });
              return linked;
            }),
          ),
        );
        if (Option.isSome(item)) {
          yield* notices.publishInbox(item.value);
        }
      });

      // complete does the steps after the comment of the change is on GitHub, and marks the change sent. A
      // reply_resolve resolves its thread first. The reply is on GitHub, so a resolve that GitHub refuses for all time
      // is only logged, and it does not hold the later changes of the item. It tells if the change stays pending.
      const complete = Effect.fn("OutgoingChanges.complete")(function* (
        repository: Repository,
        change: Change,
        comment: number,
        url: string,
      ) {
        if (change.field === replyResolveField) {
          const resolved = yield* resolveThread(
            repository,
            change.number ?? 0,
            change.replyTo ?? 0,
          ).pipe(Effect.result);
          if (resolved._tag === "Failure") {
            if (!permanentRefusal(resolved.failure)) {
              return yield* failed(repository, change, resolved.failure);
            }
            yield* Effect.logWarning("the resolve of a review thread failed").pipe(
              Effect.annotateLogs({
                repository: repository.fullName,
                number: change.number ?? 0,
                error: String(resolved.failure),
              }),
            );
          }
        }
        yield* finish(change, comment, url);
        return false;
      });

      // sendComment posts the comment of the change. It stores that a send tried the change before the post. The next
      // send of that change reads the comments before it posts.
      const sendComment = Effect.fn("OutgoingChanges.sendComment")(function* (
        repository: Repository,
        change: Change,
      ) {
        if (change.tried !== 0) {
          const looked = yield* findWrittenComment(repository, change).pipe(Effect.result);
          if (looked._tag === "Failure") {
            return yield* failed(repository, change, looked.failure);
          }
          if (Option.isSome(looked.success)) {
            return yield* complete(
              repository,
              change,
              looked.success.value.id,
              looked.success.value.url,
            );
          }
        } else {
          yield* database(setTried({ id: change.id }));
        }
        const marker = `\n\n${writeMarker(change.id)}`;
        const body = tail(change.text ?? "", commentLimit - Array.from(marker).length) + marker;
        const number = change.number ?? 0;
        const posted = yield* (
          isReply(change)
            ? replyToReviewComment(repository, number, change.replyTo ?? 0, body)
            : addComment(repository, number, body)
        ).pipe(Effect.result);
        if (posted._tag === "Failure") {
          return yield* failed(repository, change, posted.failure);
        }
        return yield* complete(repository, change, posted.success.id, posted.success.url);
      });

      // sendEdit replaces the body of the comment of the newest task of the pull request. It waits while an older
      // review_comment change of the pull request is pending, because that change stores the comment. A task with no
      // comment has none to edit, so the change is refused. The edit ends the round, so it clears the comment of the
      // task.
      const sendEdit = Effect.fn("OutgoingChanges.sendEdit")(function* (
        repository: Repository,
        change: Change,
      ) {
        const pending = yield* pendingOfItem(change);
        if (pending.some((other) => other.field === reviewCommentField && other.id < change.id)) {
          return true;
        }
        const [task] = yield* database(
          newestTaskOfPullRequest({
            repository: change.repository,
            pullRequest: change.number ?? 0,
          }),
        );
        if (task === undefined || task.reviewComment === null) {
          yield* Effect.logWarning("edit the review comment: the task has no review comment").pipe(
            Effect.annotateLogs({ repository: repository.fullName, number: change.number ?? 0 }),
          );
          yield* refuse(change);
          return false;
        }
        const updated = yield* updateComment(
          repository,
          task.reviewComment,
          change.text ?? "",
        ).pipe(Effect.result);
        if (updated._tag === "Failure") {
          return yield* failed(repository, change, updated.failure);
        }
        yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* clearReviewComment({ id: task.id });
              yield* setStatus({ status: "sent", id: change.id });
            }),
          ),
        );
        return false;
      });

      const markSent = (change: Change) => database(setStatus({ status: "sent", id: change.id }));

      // sendWrite adds the own write of the change for the event of kind that the write makes, runs write, and marks the
      // change sent. A failed write deletes the own write, because GitHub made no event.
      const sendWrite = Effect.fn("OutgoingChanges.sendWrite")(function* <E extends GitHubError>(
        repository: Repository,
        change: Change,
        label: string,
        kind: string,
        write: Effect.Effect<void, E>,
      ) {
        const ownWrite = yield* events.addOwnWrite(
          change.repository,
          change.number ?? 0,
          change.field,
          label,
          kind,
        );
        const written = yield* write.pipe(Effect.result);
        if (written._tag === "Failure") {
          yield* database(deleteOwnWrite({ id: ownWrite }));
          return yield* failed(repository, change, written.failure);
        }
        yield* markSent(change);
        return false;
      });

      // sendLabel adds the label to the issue when on is true and the issue lacks it, and removes the label when on is
      // false and the issue has it.
      const sendLabel = Effect.fn("OutgoingChanges.sendLabel")(function* (
        repository: Repository,
        change: Change,
        issue: { readonly labels: ReadonlyArray<string | { readonly name?: string }> },
        label: string,
        on: boolean,
      ) {
        if (hasLabel(issue, label) === on) {
          yield* markSent(change);
          return false;
        }
        const number = change.number ?? 0;
        return yield* sendWrite(
          repository,
          change,
          label,
          on ? "labeled" : "unlabeled",
          on ? addLabel(repository, number, label) : removeLabel(repository, number, label),
        );
      });

      // readIssue reads the issue of the change. It tells if the change stays pending, or gives the issue. A missing
      // issue refuses the change.
      const readIssue = Effect.fn("OutgoingChanges.readIssue")(function* (
        repository: Repository,
        change: Change,
      ) {
        const read = yield* githubIssue(repository, change.number ?? 0).pipe(Effect.result);
        if (read._tag === "Failure") {
          return { pending: yield* failed(repository, change, read.failure) } as const;
        }
        if (Option.isNone(read.success)) {
          yield* refuse(change);
          return { pending: false } as const;
        }
        return { issue: read.success.value } as const;
      });

      // sendSetting writes the label of the setting field to the Workstream issue when the issue differs from the row
      // of workstreams. GitHub records no event for a label that the issue already has, so the send reads the issue
      // first. A Workstream with no row or no issue has no setting to write, so the change is refused.
      const sendSetting = Effect.fn("OutgoingChanges.sendSetting")(function* (
        repository: Repository,
        change: Change,
      ) {
        const [settings] = yield* database(
          workstreamSettings({ repository: change.repository, number: change.number ?? 0 }),
        );
        if (settings === undefined) {
          yield* Effect.logWarning("write the setting: the Workstream has no settings").pipe(
            Effect.annotateLogs({
              field: change.field,
              repository: change.repository,
              number: change.number ?? 0,
            }),
          );
          yield* refuse(change);
          return false;
        }
        const read = yield* readIssue(repository, change);
        if (read.issue === undefined) {
          return read.pending;
        }
        const on = {
          autopilot: settings.autopilot,
          auto_merge: settings.auto_merge,
          evergreen: settings.evergreen,
          maintenance: settings.maintenance,
          skills: settings.skills,
        }[change.field];
        return yield* sendLabel(
          repository,
          change,
          read.issue,
          settingLabels[change.field] ?? "",
          on ?? false,
        );
      });

      const isSent = Effect.fn("OutgoingChanges.isSent")(function* (change: Change) {
        const [row] = yield* database(sentStatus({ id: change.id }));
        return row?.status === "sent";
      });

      // sendStart removes the label mobius:ready from the issue as an own write, and drops it from the copied labels of
      // the row.
      const sendStart = Effect.fn("OutgoingChanges.sendStart")(function* (
        repository: Repository,
        change: Change,
      ) {
        const read = yield* readIssue(repository, change);
        if (read.issue === undefined) {
          return read.pending;
        }
        const pending = yield* sendLabel(repository, change, read.issue, readyLabel, false);
        if (pending || !hasLabel(read.issue, readyLabel) || !(yield* isSent(change))) {
          return pending;
        }
        yield* copy.changeCopiedLabels(change.repository, change.number ?? 0, [], [readyLabel]);
        return false;
      });

      // sendTriage writes the label mobius:triage to the issue when GitHub differs from issues.triage, and then copies
      // the label to the labels of the row. A send that changes nothing leaves the labels of the row. An issue with no
      // row has no triage.
      const sendTriage = Effect.fn("OutgoingChanges.sendTriage")(function* (
        repository: Repository,
        change: Change,
      ) {
        const [row] = yield* database(
          issueTriage({ repository: change.repository, number: change.number ?? 0 }),
        );
        const triage = row?.triage ?? false;
        const read = yield* readIssue(repository, change);
        if (read.issue === undefined) {
          return read.pending;
        }
        const pending = yield* sendLabel(repository, change, read.issue, triageLabel, triage);
        if (pending || hasLabel(read.issue, triageLabel) === triage || !(yield* isSent(change))) {
          return pending;
        }
        yield* copy.changeCopiedLabels(
          change.repository,
          change.number ?? 0,
          triage ? [triageLabel] : [],
          triage ? [] : [triageLabel],
        );
        return false;
      });

      // send sends the pending outgoing change, and marks it sent or refused. It tells if the change stays pending.
      // Only a failed read or write of the database is an error. The caller holds the lock of the item.
      const send: (
        repository: Repository,
        change: Change,
      ) => Effect.Effect<boolean, OutgoingError> = Effect.fn("OutgoingChanges.send")(function* (
        repository: Repository,
        change: Change,
      ) {
        if (change.issue !== null || fieldsOfGo.has(change.field)) {
          const sent = yield* goSocket.sendField(repository.fullName, change.id);
          if (sent.stays || !sent.remaining || change.issue === null) {
            return sent.stays;
          }
          return yield* sendRemaining(repository, change.issue);
        }
        if (change.field === "start") {
          return yield* sendStart(repository, change);
        }
        if (change.field === "triage") {
          return yield* sendTriage(repository, change);
        }
        if (change.field in settingLabels) {
          return yield* sendSetting(repository, change);
        }
        if (change.field === reviewCommentEditField) {
          return yield* sendEdit(repository, change);
        }
        return yield* sendComment(repository, change);
      });

      // sendRemaining sends the pending changes of the issue row under the lock that the caller holds.
      const sendRemaining: (
        repository: Repository,
        issue: number,
      ) => Effect.Effect<boolean, OutgoingError> = Effect.fn("OutgoingChanges.sendRemaining")(
        function* (repository: Repository, issue: number) {
          const pending = yield* database(listPending(repository.fullName));
          for (const change of pending.filter((other) => other.issue === issue)) {
            if (yield* send(repository, change)) {
              return true;
            }
          }
          return false;
        },
      );

      const sendNow = Effect.fn("OutgoingChanges.sendNow")(function* (
        repositoryName: string,
        id: number,
      ) {
        const found = yield* github.repository(repositoryName).pipe(Effect.option);
        if (Option.isNone(found)) {
          return;
        }
        const repository = found.value;
        const [first] = yield* database(findChange({ id }));
        if (first === undefined || first.status !== "pending") {
          return;
        }
        yield* lockOf(repositoryName, itemOf(first)).withPermits(1)(
          Effect.gen(function* () {
            const [change] = yield* database(findChange({ id }));
            if (change === undefined || change.status !== "pending") {
              return;
            }
            const pending = yield* pendingOfItem(change);
            for (const next of pending) {
              const stays = yield* send(repository, next);
              if (stays || next.id === change.id) {
                return;
              }
            }
          }),
        );
      });

      // sendLocked is send for the poll. It tells that the change stays pending when another send holds the item.
      const sendLocked = Effect.fn("OutgoingChanges.sendLocked")(function* (
        repository: Repository,
        change: Change,
      ) {
        const sent = yield* lockOf(repository.fullName, itemOf(change)).withPermitsIfAvailable(1)(
          Effect.gen(function* () {
            const [current] = yield* database(findChange({ id: change.id }));
            if (current === undefined || current.status !== "pending") {
              return false;
            }
            return yield* send(repository, current);
          }),
        );
        return Option.getOrElse(sent, () => true);
      });

      const sendAll = Effect.fn("OutgoingChanges.sendAll")(function* (repositoryName: string) {
        const found = yield* github.repository(repositoryName).pipe(Effect.option);
        if (Option.isNone(found)) {
          return;
        }
        const repository = found.value;
        const changes = yield* database(listPending(repositoryName));
        const waiting = new Set<string>();
        for (const change of changes) {
          const item = itemOf(change);
          if (waiting.has(item)) {
            continue;
          }
          const stays = yield* sendLocked(repository, change).pipe(
            Effect.catch((error) =>
              Effect.logWarning("the send of an outgoing change failed").pipe(
                Effect.annotateLogs({
                  id: change.id,
                  field: change.field,
                  repository: repositoryName,
                  error: String(error),
                }),
                Effect.as(true),
              ),
            ),
          );
          if (stays) {
            waiting.add(item);
          }
        }
      });

      const sendPending = Effect.fn("OutgoingChanges.sendPending")(function* (
        repositoryName: string,
        number: number,
      ) {
        const found = yield* github.repository(repositoryName).pipe(Effect.option);
        if (Option.isNone(found)) {
          return;
        }
        const repository = found.value;
        const pending = yield* database(listPending(repositoryName));
        for (const change of pending.filter((other) => itemOf(other) === `number:${number}`)) {
          if (yield* sendLocked(repository, change)) {
            return;
          }
        }
      });

      const sendIssueCreateNow = Effect.fn("OutgoingChanges.sendIssueCreateNow")(function* (
        repositoryName: string,
        issue: number,
        create: number,
      ) {
        const found = yield* github.repository(repositoryName).pipe(Effect.option);
        if (Option.isNone(found)) {
          return;
        }
        const repository = found.value;
        yield* lockOf(repositoryName, `issue:${issue}`).withPermits(1)(
          Effect.gen(function* () {
            const [change] = yield* database(findChange({ id: create }));
            if (change === undefined) {
              return yield* Effect.fail(new DatabaseError({ cause: "the create change is gone" }));
            }
            if (change.status === "pending") {
              const pending = yield* pendingOfItem(change);
              if (pending[0]?.id === change.id) {
                yield* send(repository, change);
              }
            }
            const [row] = yield* database(issueNumber({ id: issue }));
            if (row === undefined || row.number !== null) {
              return;
            }
            yield* database(setAwaitsNumber({ id: issue }));
          }),
        );
      });

      const postComment = Effect.fn("OutgoingChanges.postComment")(function* (
        repository: string,
        number: number,
        text: string,
      ) {
        const at = DateTime.formatIso(yield* DateTime.now);
        const [added] = yield* database(addChange({ repository, number, text, at }));
        if (added !== undefined) {
          yield* sendNow(repository, added.id);
        }
      });

      const postCommentOnce = Effect.fn("OutgoingChanges.postCommentOnce")(function* (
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
        yield* postComment(repository, number, text);
      });

      const linkSentApproval = Effect.fn("OutgoingChanges.linkSentApproval")(function* (
        task: number,
      ) {
        const [current] = yield* database(findTask({ id: task }));
        if (current === undefined || current.approvedAgainComment === null) {
          return;
        }
        const item = yield* database(linkReport(current, current.approvedAgainComment, null));
        if (Option.isSome(item)) {
          yield* notices.publishInbox(item.value);
        }
      });

      return OutgoingChanges.of({
        sendNow,
        sendAll,
        sendPending,
        sendIssueCreateNow,
        postComment,
        postCommentOnce,
        linkSentApproval,
      });
    }),
  );
}
