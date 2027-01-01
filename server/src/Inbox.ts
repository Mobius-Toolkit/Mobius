import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { type AskedQuestion, InboxItem, NewInboxItem } from "./api/Inbox.ts";
import { GitHub, type GitHubError, issue as readIssue, type UnknownRepository } from "./GitHub.ts";
import { GoNotices } from "./GoNotices.ts";
import type { GoSocketError } from "./GoSocket.ts";

const readyKind = "ready for review";
const questionKind = "question";
const stoppedKind = "stopped";
const lostKind = "lost";
const labelsField = "state_labels";

const columns = `id, kind, organization, repository, workstream_repository AS workstreamRepository, workstream, issue,
  pull_request AS pullRequest, title, reason, text, link, time, dismissed_at AS dismissedAt, report_link AS reportLink,
  chat_message AS chatMessage, merging, merge_refusal AS mergeRefusal, questions, answer, withdrawn, metadata,
  answered_in_chat AS answeredInChat`;

const Id = Schema.Struct({ id: Schema.Int });
const IssueKey = Schema.Struct({ repository: Schema.String, issue: Schema.Int });

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

const chatOf = (item: typeof InboxItem.Type) => ({
  organization: item.organization,
  repository: item.workstreamRepository,
  workstream: item.workstream,
});

export class Inbox extends Context.Service<
  Inbox,
  {
    // add stores the item at the time now, and sends it to the listeners.
    readonly add: (
      item: typeof NewInboxItem.Type,
    ) => Effect.Effect<typeof InboxItem.Type, DatabaseError>;
    // addQuestion adds a chat message with the text of the question item to the chat of the item, then the item with a
    // link to the message, and sends both to the listeners.
    readonly addQuestion: (
      item: typeof NewInboxItem.Type,
    ) => Effect.Effect<typeof InboxItem.Type, DatabaseError | GoSocketError>;
    // ask replaces the open question items of the issue with a new question item, in one transaction with the comment
    // of the question and the change of the state labels. It gives the ids of the outgoing changes, which the caller
    // sends.
    readonly ask: (question: typeof AskedQuestion.Type) => Effect.Effect<
      {
        readonly comment: number;
        readonly labels: number;
      },
      DatabaseError | GoSocketError
    >;
    readonly get: (
      id: number,
    ) => Effect.Effect<Option.Option<typeof InboxItem.Type>, DatabaseError>;
    // open gives the items that the Owner did not dismiss, the oldest first.
    readonly open: Effect.Effect<ReadonlyArray<typeof InboxItem.Type>, DatabaseError>;
    // openOfKind gives the items of kind that the Owner did not dismiss, the oldest first.
    readonly openOfKind: (
      kind: string,
    ) => Effect.Effect<ReadonlyArray<typeof InboxItem.Type>, DatabaseError>;
    // openIssueItems gives each open item of the kinds on the issue number of the repository.
    readonly openIssueItems: (
      repository: string,
      issue: number,
      kinds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<typeof InboxItem.Type>, DatabaseError>;
    readonly hasOpenQuestion: (
      repository: string,
      issue: number,
    ) => Effect.Effect<boolean, DatabaseError>;
    // dismiss removes the item from the Inbox. The dismiss of a question or lost item of an issue adds the outgoing
    // change of the state labels of that issue in the same transaction, and sends it.
    readonly dismiss: (id: number) => Effect.Effect<void, DatabaseError | GoSocketError>;
    readonly dismissIssueItems: (
      repository: string,
      issue: number,
      kinds: ReadonlyArray<string>,
    ) => Effect.Effect<void, DatabaseError | GoSocketError>;
    // withdrawQuestion marks the item as withdrawn and dismisses it.
    readonly withdrawQuestion: (id: number) => Effect.Effect<void, DatabaseError | GoSocketError>;
    // reopenStoppedItem opens the newest stopped item of the issue of the question item again, when the live task of
    // the issue is in needs_human and a question item of the issue was open when the stopped item closed.
    readonly reopenStoppedItem: (
      question: number,
    ) => Effect.Effect<void, DatabaseError | GoSocketError>;
    // publishItem sends the item to the listeners again, unless the Owner dismissed it.
    readonly publishItem: (id: number) => Effect.Effect<void, DatabaseError>;
    // publishReadyItems sends each open ready for review item of the task to the listeners again.
    readonly publishReadyItems: (task: number) => Effect.Effect<void, DatabaseError>;
    // close dismisses each item of the repository whose action of the Owner is done. It reads the issue of the item
    // from GitHub.
    //   - A stopped task is done when its task is no longer in needs_human. A Judge that runs from needs_human keeps
    //     it open.
    //   - A lost task is done when the issue has a live task.
    //   - Each of these items and each question is done when its issue is closed.
    // A ready for review item is not done when its issue is closed: it stays until its task leaves ready_for_review.
    readonly close: (
      repository: string,
    ) => Effect.Effect<void, DatabaseError | GoSocketError | GitHubError | UnknownRepository>;
    // mergingPullRequests gives the numbers of the pull requests of the ready for review items of the repository in
    // the merging state. A dismissed item counts: the Owner started the merge, and the poll must read the approval to
    // do it.
    readonly mergingPullRequests: (
      repository: string,
    ) => Effect.Effect<ReadonlyArray<number>, DatabaseError>;
    // openReadyItems gives the open ready for review items of the issue.
    readonly openReadyItems: (
      repository: string,
      issue: number,
    ) => Effect.Effect<ReadonlyArray<typeof InboxItem.Type>, DatabaseError>;
    // setMergeItems sets merging and the reason on each open ready for review item of the issue in one transaction. A
    // dismissed item changes only to end its merging state. With unchangedFrom, it changes nothing and gives false
    // when an open item is merging or has another reason than unchangedFrom.
    readonly setMergeItems: (
      repository: string,
      issue: number,
      merging: number,
      reason: string,
      unchangedFrom?: string,
    ) => Effect.Effect<boolean, DatabaseError>;
  }
>()("mobius/server/Inbox") {
  static readonly layer = Layer.effect(
    Inbox,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;
      const go = yield* GoNotices;

      const getItem = SqlSchema.findOneOption({
        Request: Schema.Int,
        Result: InboxItem,
        execute: (id) => sql.unsafe(`SELECT ${columns} FROM inbox_items WHERE id = ?`, [id]),
      });

      const openItems = SqlSchema.findAll({
        Request: Schema.Void,
        Result: InboxItem,
        execute: () =>
          sql.unsafe(`SELECT ${columns} FROM inbox_items WHERE dismissed_at IS NULL ORDER BY id`),
      });

      const issueItems = SqlSchema.findAll({
        Request: Schema.Struct({ ...IssueKey.fields, kind: Schema.String }),
        Result: InboxItem,
        execute: (key) =>
          sql.unsafe(
            `SELECT ${columns} FROM inbox_items WHERE repository = ? AND issue = ? AND kind = ? ORDER BY id`,
            [key.repository, key.issue, key.kind],
          ),
      });

      const newestItem = SqlSchema.findOneOption({
        Request: Schema.Struct({ ...IssueKey.fields, kind: Schema.String }),
        Result: InboxItem,
        execute: (key) =>
          sql.unsafe(
            `SELECT ${columns} FROM inbox_items WHERE repository = ? AND issue = ? AND kind = ?
             ORDER BY id DESC LIMIT 1`,
            [key.repository, key.issue, key.kind],
          ),
      });

      const mergingItems = SqlSchema.findAll({
        Request: Schema.String,
        Result: Schema.Struct({ pullRequest: Schema.Int }),
        execute: (repository) => sql`
          SELECT pull_request AS pullRequest FROM inbox_items
          WHERE repository = ${repository} AND kind = 'ready for review' AND merging != 0 AND EXISTS (
            SELECT 1 FROM tasks
            WHERE tasks.repository = inbox_items.repository AND tasks.issue = inbox_items.issue
              AND tasks.pull_request = inbox_items.pull_request AND tasks.state = 'ready_for_review')
          ORDER BY id`,
      });

      const liveTask = SqlSchema.findAll({
        Request: IssueKey,
        Result: Schema.Struct({
          id: Schema.Int,
          state: Schema.String,
          worker: Schema.NullOr(Schema.String),
          workerInput: Schema.NullOr(Schema.String),
        }),
        execute: (key) => sql`
          SELECT id, state, worker, worker_input AS workerInput FROM tasks
          WHERE repository = ${key.repository} AND issue = ${key.issue} AND state <> 'ended'`,
      });

      const taskById = SqlSchema.findOneOption({
        Request: Schema.Int,
        Result: IssueKey,
        execute: (id) => sql`SELECT repository, issue FROM tasks WHERE id = ${id}`,
      });

      const insertItem = SqlSchema.findOne({
        Request: Schema.Struct({
          ...NewInboxItem.fields,
          chatMessage: Schema.NullOr(Schema.Int),
          time: Schema.String,
        }),
        Result: Id,
        execute: (row) => sql`
          INSERT INTO inbox_items (kind, organization, repository, workstream_repository, workstream, issue, title,
                                   reason, text, link, pull_request, chat_message, merging, questions, time)
          VALUES (${row.kind}, ${row.organization}, ${row.repository}, ${row.workstreamRepository}, ${row.workstream},
                  ${row.issue}, ${row.title}, ${row.reason}, ${row.text}, ${row.link}, ${row.pullRequest},
                  ${row.chatMessage}, ${row.merging}, ${row.questions}, ${row.time})
          RETURNING id`,
      });

      const dismissRow = SqlSchema.void({
        Request: Schema.Struct({ id: Schema.Int, at: Schema.String }),
        execute: (row) => sql`UPDATE inbox_items SET dismissed_at = ${row.at} WHERE id = ${row.id}`,
      });

      const reopenRow = SqlSchema.void({
        Request: Schema.Int,
        execute: (id) => sql`UPDATE inbox_items SET dismissed_at = NULL WHERE id = ${id}`,
      });

      const withdrawRow = SqlSchema.void({
        Request: Schema.Int,
        execute: (id) => sql`UPDATE inbox_items SET withdrawn = 1 WHERE id = ${id}`,
      });

      const mergeRow = SqlSchema.void({
        Request: Schema.Struct({
          id: Schema.Int,
          merging: Schema.Int,
          reason: Schema.String,
        }),
        execute: (row) => sql`
          UPDATE inbox_items SET merging = ${row.merging}, merge_refusal = ${row.reason} WHERE id = ${row.id}`,
      });

      const insertMessage = SqlSchema.findOne({
        Request: Schema.Struct({
          organization: Schema.String,
          repository: Schema.String,
          workstream: Schema.Int,
          text: Schema.String,
          time: Schema.String,
        }),
        Result: Id,
        execute: (row) => sql`
          INSERT INTO chat_messages (organization, repository, workstream, author, time, text, browser_id,
                                     inbox_items, voice, voice_seconds, selections, display_only, links)
          VALUES (${row.organization}, ${row.repository}, ${row.workstream}, 'Question', ${row.time}, ${row.text},
                  NULL, '[]', 0, 0, '[]', 0, '[]')
          RETURNING id`,
      });

      const addChange = SqlSchema.findOne({
        Request: Schema.Struct({
          repository: Schema.String,
          issue: Schema.Int,
          field: Schema.String,
          text: Schema.NullOr(Schema.String),
          at: Schema.String,
        }),
        Result: Id,
        execute: (row) => sql`
          INSERT INTO outgoing_changes (integration, repository, number, field, text, status, created_at)
          VALUES ('github', ${row.repository}, ${row.issue}, ${row.field}, ${row.text}, 'pending', ${row.at})
          RETURNING id`,
      });

      const questionWasOpen = SqlSchema.findOne({
        Request: Schema.Struct({ ...IssueKey.fields, dismissed: Schema.String }),
        Result: Schema.Struct({ found: Schema.BooleanFromBit }),
        execute: (row) => sql`
          SELECT EXISTS (
            SELECT 1 FROM inbox_items
            WHERE repository = ${row.repository} AND issue = ${row.issue} AND kind = 'question'
              AND julianday(time) <= julianday(${row.dismissed})
              AND (dismissed_at IS NULL OR julianday(dismissed_at) >= julianday(${row.dismissed}))
          ) AS found`,
      });

      const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

      const require = Effect.fn("Inbox.require")(function* (id: number) {
        const found = yield* getItem(id);
        if (Option.isNone(found)) {
          return yield* new DatabaseError({ cause: `the Inbox has no item ${id}` });
        }
        return found.value;
      });

      const add = Effect.fn("Inbox.add")(function* (item: typeof NewInboxItem.Type) {
        const time = yield* now;
        const { id } = yield* insertItem({ ...item, chatMessage: item.chatMessage ?? null, time });
        const stored = yield* require(id);
        yield* go.publishInbox(id);
        return stored;
      });

      const addQuestion = Effect.fn("Inbox.addQuestion")(function* (
        item: typeof NewInboxItem.Type,
      ) {
        const time = yield* now;
        const added = yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              const message = yield* insertMessage({
                organization: item.organization,
                repository: item.workstreamRepository,
                workstream: item.workstream,
                text: item.text,
                time,
              });
              const { id } = yield* insertItem({ ...item, chatMessage: message.id, time });
              return { id, message: message.id };
            }),
          ),
        );
        const stored = yield* database(require(added.id));
        const message = added.message;
        yield* announceQuestion(stored, message);
        return stored;
      });

      const announceQuestion = Effect.fn("Inbox.announceQuestion")(function* (
        item: typeof InboxItem.Type,
        message: number,
      ) {
        yield* go.publishInbox(item.id);
        yield* go.publishMessage(message);
        yield* go.publishUnread(chatOf(item));
      });

      const ask = Effect.fn("Inbox.ask")(function* (question: typeof AskedQuestion.Type) {
        const at = yield* now;
        const stored = yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              const message = (yield* insertMessage({
                organization: question.organization,
                repository: question.workstreamRepository,
                workstream: question.workstream,
                text: question.text,
                time: at,
              })).id;
              const replaced = yield* issueItems({
                repository: question.repository,
                issue: question.issue,
                kind: questionKind,
              });
              const dismissed: Array<number> = [];
              for (const item of replaced) {
                if (item.dismissedAt === null) {
                  yield* dismissRow({ id: item.id, at });
                  dismissed.push(item.id);
                }
              }
              const comment = yield* addChange({
                repository: question.repository,
                issue: question.issue,
                field: "question",
                text: question.comment,
                at,
              });
              const { id } = yield* insertItem({
                kind: questionKind,
                organization: question.organization,
                repository: question.repository,
                workstreamRepository: question.workstreamRepository,
                workstream: question.workstream,
                issue: question.issue,
                pullRequest: 0,
                title: question.title,
                reason: "The Lead asks a question",
                text: question.text,
                link: question.link,
                merging: 0,
                questions: question.questions,
                chatMessage: message,
                time: at,
              });
              const labels = yield* addChange({
                repository: question.repository,
                issue: question.issue,
                field: labelsField,
                text: null,
                at,
              });
              return { dismissed, id, message, comment: comment.id, labels: labels.id };
            }),
          ),
        );
        for (const id of stored.dismissed) {
          yield* go.publishInbox(id);
        }
        const item = yield* database(require(stored.id));
        yield* announceQuestion(item, stored.message);
        return { comment: stored.comment, labels: stored.labels };
      });

      const openIssueItems = Effect.fn("Inbox.openIssueItems")(function* (
        repository: string,
        issue: number,
        kinds: ReadonlyArray<string>,
      ) {
        const items = yield* openItems();
        return items.filter(
          (item) =>
            item.repository === repository && item.issue === issue && kinds.includes(item.kind),
        );
      });

      const dismiss = Effect.fn("Inbox.dismiss")(function* (id: number) {
        const at = yield* now;
        const stored = yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* require(id);
              yield* dismissRow({ id, at });
              const item = yield* require(id);
              if (item.issue === 0 || (item.kind !== questionKind && item.kind !== lostKind)) {
                return { item, change: 0 };
              }
              const change = yield* addChange({
                repository: item.repository,
                issue: item.issue,
                field: labelsField,
                text: null,
                at,
              });
              return { item, change: change.id };
            }),
          ),
        );
        yield* go.publishInbox(id);
        if (stored.change !== 0) {
          yield* go.sendLabels(stored.item.repository, stored.change);
        }
        return stored.item;
      });

      const dismissIssueItems = Effect.fn("Inbox.dismissIssueItems")(function* (
        repository: string,
        issue: number,
        kinds: ReadonlyArray<string>,
      ) {
        for (const item of yield* database(openIssueItems(repository, issue, kinds))) {
          yield* dismiss(item.id);
        }
      });

      const reopenStoppedItem = Effect.fn("Inbox.reopenStoppedItem")(function* (question: number) {
        const asked = yield* database(require(question));
        const key = { repository: asked.repository, issue: asked.issue };
        const tasks = yield* database(liveTask(key));
        const task = tasks[0];
        if (task === undefined || task.state !== "needs_human") {
          return;
        }
        const stopped = yield* database(newestItem({ ...key, kind: stoppedKind }));
        if (Option.isNone(stopped) || stopped.value.dismissedAt === null) {
          return;
        }
        const replaced = yield* database(
          questionWasOpen({ ...key, dismissed: stopped.value.dismissedAt }),
        );
        if (!replaced.found) {
          return;
        }
        yield* database(reopenRow(stopped.value.id));
        yield* go.publishInbox(stopped.value.id);
      });

      const actionDone = Effect.fn("Inbox.actionDone")(function* (
        state: string | undefined,
        item: typeof InboxItem.Type,
      ) {
        if (state === undefined || state === "closed") {
          return true;
        }
        const tasks = yield* liveTask({ repository: item.repository, issue: item.issue });
        const task = tasks[0];
        if (item.kind === stoppedKind) {
          return (
            task === undefined ||
            (task.state !== "needs_human" &&
              !(
                task.state === "working" &&
                task.worker === "judge" &&
                task.workerInput === "needs_human"
              ))
          );
        }
        return item.kind === lostKind && task !== undefined;
      });

      const close = Effect.fn("Inbox.close")(function* (repositoryName: string) {
        const items = yield* database(openItems());
        const repository = yield* github.repository(repositoryName);
        for (const item of items) {
          if (
            item.repository !== repositoryName ||
            ![questionKind, stoppedKind, lostKind].includes(item.kind)
          ) {
            continue;
          }
          const found = yield* readIssue(repository, item.issue);
          const state = Option.isSome(found) ? found.value.state : undefined;
          if (yield* database(actionDone(state, item))) {
            yield* dismiss(item.id);
          }
        }
      });

      const setMergeItems = Effect.fn("Inbox.setMergeItems")(function* (
        repository: string,
        issue: number,
        merging: number,
        reason: string,
        unchangedFrom?: string,
      ) {
        const changed = yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              const items = yield* issueItems({ repository, issue, kind: readyKind });
              if (
                unchangedFrom !== undefined &&
                items.some(
                  (item) =>
                    item.dismissedAt === null &&
                    (item.merging !== 0 || item.mergeRefusal !== unchangedFrom),
                )
              ) {
                return undefined;
              }
              const ids: Array<number> = [];
              for (const item of items) {
                if (item.dismissedAt !== null && (merging !== 0 || item.merging === 0)) {
                  continue;
                }
                yield* mergeRow({ id: item.id, merging, reason });
                ids.push(item.id);
              }
              return ids;
            }),
          ),
        );
        if (changed === undefined) {
          return false;
        }
        for (const id of changed) {
          yield* go.publishInbox(id);
        }
        return true;
      });

      return Inbox.of({
        add: (item) => database(add(item)),
        addQuestion,
        ask,
        get: (id) => database(getItem(id)),
        open: database(openItems()),
        openOfKind: (kind) =>
          database(
            openItems().pipe(Effect.map((items) => items.filter((item) => item.kind === kind))),
          ),
        openIssueItems: (repository, issue, kinds) =>
          database(openIssueItems(repository, issue, kinds)),
        hasOpenQuestion: (repository, issue) =>
          database(
            openIssueItems(repository, issue, [questionKind]).pipe(
              Effect.map((items) => items.length > 0),
            ),
          ),
        dismiss: (id) => dismiss(id).pipe(Effect.asVoid),
        dismissIssueItems,
        withdrawQuestion: (id) =>
          database(withdrawRow(id)).pipe(Effect.andThen(dismiss(id)), Effect.asVoid),
        reopenStoppedItem,
        publishItem: (id) =>
          database(
            getItem(id).pipe(
              Effect.flatMap((found) =>
                Option.isSome(found) && found.value.dismissedAt === null
                  ? go.publishInbox(id)
                  : Effect.void,
              ),
            ),
          ),
        publishReadyItems: (task) =>
          database(
            Effect.gen(function* () {
              const found = yield* taskById(task);
              if (Option.isNone(found)) {
                return;
              }
              const items = yield* issueItems({ ...found.value, kind: readyKind });
              for (const item of items) {
                if (item.dismissedAt === null) {
                  yield* go.publishInbox(item.id);
                }
              }
            }),
          ),
        close,
        mergingPullRequests: (repository) =>
          database(
            mergingItems(repository).pipe(Effect.map((rows) => rows.map((row) => row.pullRequest))),
          ),
        openReadyItems: (repository, issue) =>
          database(
            issueItems({ repository, issue, kind: readyKind }).pipe(
              Effect.map((items) => items.filter((item) => item.dismissedAt === null)),
            ),
          ),
        setMergeItems,
      });
    }),
  );
}
