import { Context, Effect, Layer, Option, Ref, Schema } from "effect";
import { Base64 } from "effect/encoding";
import { FileSystem } from "effect/FileSystem";
import { SqlClient, SqlSchema } from "effect/sql";
import { BadRequest } from "./api/Usage.ts";
import { DatabaseError } from "./api/DatabaseError.ts";
import {
  type AttachmentParts,
  InboxEntry,
  type InboxItem,
  InboxKind,
  InboxNotFound,
  InboxRefused,
  Question,
} from "./api/Inbox.ts";
import { DeploymentTodos, eventRef } from "./DeploymentTodos.ts";
import { GitHub, pullRequest, type GitHubError, type UnknownRepository } from "./GitHub.ts";
import { GoNotices, type OwnerMessage } from "./GoNotices.ts";
import { GoSocket, type GoSocketError } from "./GoSocket.ts";
import { Inbox } from "./Inbox.ts";
import { MissingWorkstreams } from "./MissingWorkstreams.ts";

const questionKind = "question";
const readyKind = "ready for review";
const failedKind = "Lead failed";
const todoKind = "todo";
const ownerActionKind = "owner action";
const imageTypes = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const maxImages = 4;
const maxImageSize = 5 * 1024 * 1024;
const missingKinds = ["missing maintenance", "missing skills"];
const failedMessageStartLength = 40;

const StoredTodo = Schema.Struct({
  task: Schema.Int,
  kind: Schema.String,
  name: Schema.String,
  path: Schema.String,
  line: Schema.Int,
  reason: Schema.String,
  note: Schema.String,
  mandatory: Schema.Int,
  afterMerge: Schema.Int,
});

const decodeQuestions = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Question)));
const decodeKind = Schema.decodeUnknownEffect(InboxKind);

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

const failedMessageStart = (text: string) => {
  const [first = ""] = text.trim().split("\n");
  const runes = Array.from(first.trim());
  return runes.length <= failedMessageStartLength
    ? runes.join("")
    : `${runes.slice(0, failedMessageStartLength).join("")}…`;
};

const pullRequestUrl = (item: typeof InboxItem.Type) => {
  if (item.pullRequest === 0) {
    return "";
  }
  const suffix = `/issues/${item.issue}`;
  const base = item.link.endsWith(suffix) ? item.link.slice(0, -suffix.length) : item.link;
  return `${base}/pull/${item.pullRequest}`;
};

// A browser sends each new line of a multipart text field as CRLF.
const unixLines = (text: string) => text.replaceAll("\r\n", "\n");

const isEmpty = (text: string) => text.trim() === "";

const inboxChat = (item: typeof InboxItem.Type) => ({
  organization: item.organization,
  repository: item.workstreamRepository,
  workstream: item.workstream,
});

const dieOnGo = <A, E>(effect: Effect.Effect<A, E | GoSocketError>) =>
  effect.pipe(Effect.catchTag("GoSocketError", Effect.die));

// warn runs a write after an action that has succeeded, so a failed write only goes to the log.
const warn = (item: number, what: string, write: Effect.Effect<void, GoSocketError>) =>
  write.pipe(
    Effect.catchTag("GoSocketError", (error) =>
      Effect.logWarning(`The ${what} of the Inbox item failed`).pipe(
        Effect.annotateLogs({ item, error: error.message }),
      ),
    ),
  );

const itemName = (item: typeof InboxItem.Type) =>
  item.title === "" ? `the item "${item.reason}"` : `"${item.title}"`;

interface Attachments {
  readonly images?: typeof AttachmentParts.images.Type;
  readonly inboxItems?: typeof AttachmentParts.inboxItems.Type;
  readonly selections?: typeof AttachmentParts.selections.Type;
  readonly voice?: typeof AttachmentParts.voice.Type;
  readonly voiceSeconds?: number | undefined;
}

interface AnswerBody extends Attachments {
  readonly text: string;
}

const inboxItemTitle = (card: (typeof OwnerMessage.Type.inboxItems)[number]) =>
  card.reference === "" ? card.title : `${card.reference} ${card.title}`;

const selectionSource = (selection: (typeof OwnerMessage.Type.selections)[number]) => {
  const part = selection.part === "" ? "" : ` · ${selection.part}`;
  switch (selection.source) {
    case "task":
      return selection.reference + part;
    case "message":
      return `${selection.messageAuthor} message`;
    case "brief":
      return `Brief of ${selection.reference}${part}`;
    default:
      return `Inbox item${selection.reference === "" ? "" : ` ${selection.reference}`}${part}`;
  }
};

// The Markdown of the Inbox items and the selections, for a comment on GitHub, which has no image.
const attachmentsMarkdown = (message: typeof OwnerMessage.Type) =>
  [
    ...message.inboxItems.map(
      (card) => `Inbox item: ${inboxItemTitle(card)}${card.link === "" ? "" : ` (${card.link})`}`,
    ),
    ...message.selections.map((selection) => {
      const source = `_${selectionSource(selection)}_${selection.link === "" ? "" : ` (${selection.link})`}`;
      const quote = selection.text
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
      return `${source}\n\n${quote}`;
    }),
  ].join("\n\n");

// The card of the item in a message, as itemReference in the web client gives it.
const cardReference = (item: typeof InboxItem.Type) => {
  if (item.issue === 0) {
    return "";
  }
  const ofPullRequest =
    item.kind === readyKind ||
    item.kind === todoKind ||
    (item.kind === ownerActionKind && item.pullRequest !== 0);
  return ofPullRequest ? `PR #${item.pullRequest}` : `#${item.issue}`;
};

export class InboxItems extends Context.Service<
  InboxItems,
  {
    // list gives the items that the Owner did not dismiss, the oldest first.
    readonly list: Effect.Effect<ReadonlyArray<typeof InboxEntry.Type>, DatabaseError>;
    // format gives the item id as the web client and the live events show it.
    readonly format: (id: number) => Effect.Effect<typeof InboxEntry.Type, DatabaseError>;
    // dismissByOwner removes the item id at the request of the Owner, and gives the text of the Record for the chat of
    // the item. For a todo item, it also marks the todo as dismissed, and it refuses an item that is not open and a
    // mandatory todo. It refuses an open owner action item, because the task waits for the action. For an item of a
    // missing Workstream, it also stores that the Owner dismissed the kind for the organization, so the check adds no
    // new item.
    readonly dismissByOwner: (
      id: number,
    ) => Effect.Effect<string, InboxRefused | DatabaseError | GitHubError | UnknownRepository>;
    // sendAgain cancels the waiting message of the open Lead failed item id and closes the item. Then the chat gets a
    // copy of the message with its text, images and Inbox items. A message that is already delivered only closes the
    // item. It gives the text of the Record for the chat of the item, and it refuses an item with no message to send
    // and a restart for an upgrade.
    readonly sendAgain: (
      id: number,
    ) => Effect.Effect<string, InboxRefused | DatabaseError | GitHubError | UnknownRepository>;
    // answer posts the text as a comment of the Owner on the issue of the Inbox item id, with the user token of the
    // Owner. The comment has the Inbox items and the selections as Markdown before the text. GitHub has no image in a
    // comment, so the images go to the chat of the item in a message of the Owner with the URL of the comment. For a
    // question of the Coordinator, it adds the message to the Coordinator chat, dismisses the item, and gives an empty
    // URL. For a question of an issue, it also acts on the comment at once, so the poll treats it as handled. It
    // gives the URL and the text of the Record.
    readonly answer: (
      id: number,
      body: AnswerBody,
    ) => Effect.Effect<
      { readonly data: { readonly url: string }; readonly record: string },
      BadRequest | InboxNotFound | InboxRefused | DatabaseError | GitHubError | UnknownRepository
    >;
    // done marks the todo or the action of the Owner of the open Inbox item id as done with the note. A note with an
    // image, an Inbox item or a selection goes to the chat of the item in a message that the agent gets. It gives the
    // changed item and the text of the Record, and it refuses an item that is not an open todo or an open action of
    // the Owner, and a task that does not wait for the action.
    readonly done: (
      id: number,
      body: {
        readonly note: string;
        readonly images?: typeof AttachmentParts.images.Type;
        readonly inboxItems?: typeof AttachmentParts.inboxItems.Type;
        readonly selections?: typeof AttachmentParts.selections.Type;
        readonly voice?: typeof AttachmentParts.voice.Type;
        readonly voiceSeconds?: number | undefined;
      },
    ) => Effect.Effect<
      { readonly data: typeof InboxEntry.Type; readonly record: string },
      BadRequest | InboxNotFound | InboxRefused | DatabaseError | GitHubError | UnknownRepository
    >;
    // merge approves the pull request of the open ready for review item id with the user token of the Owner, marks the
    // item as merging and starts a poll at once. The poll merges the pull request. It gives the changed item and the
    // text of the Record. It refuses an item that is not open, a task that is not ready for review with the pull
    // request of the item, a task with a blocking todo, a pull request that is not open, and an Owner who did not
    // authorize the Mobius App. Two requests take turns, so they give one review.
    readonly merge: (
      id: number,
    ) => Effect.Effect<
      { readonly data: typeof InboxEntry.Type; readonly record: string },
      InboxNotFound | InboxRefused | DatabaseError | GitHubError | UnknownRepository
    >;
  }
>()("mobius/server/InboxItems") {
  static readonly layer = Layer.effect(
    InboxItems,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const inbox = yield* Inbox;
      const todos = yield* DeploymentTodos;
      const missing = yield* MissingWorkstreams;
      const notices = yield* GoNotices;
      const goSocket = yield* GoSocket;
      const github = yield* GitHub;
      const fs = yield* FileSystem;

      const todoOfItem = SqlSchema.findOneOption({
        Request: Schema.Int,
        Result: StoredTodo,
        execute: (item) => sql`
          SELECT task, kind, name, path, line, reason, note, mandatory, after_merge AS afterMerge
          FROM deployment_todos WHERE inbox_item = ${item}`,
      });

      const todoView = Effect.fn("InboxItems.todoView")(function* (item: typeof InboxItem.Type) {
        const found = yield* database(todoOfItem(item.id));
        if (Option.isNone(found)) {
          return yield* new DatabaseError({
            cause: `no deployment todo for inbox item ${item.id}`,
          });
        }
        const todo = found.value;
        const { mandatory, afterMerge } = yield* todos.marks(todo);
        return {
          kind: todo.kind,
          name: todo.name,
          path: todo.path,
          line: todo.line,
          reason: todo.reason,
          mandatory,
          note: todo.note,
          dismissable: item.dismissedAt === null && !mandatory,
          afterMerge,
        };
      });

      const entry = Effect.fn("InboxItems.entry")(function* (item: typeof InboxItem.Type) {
        const kind = yield* database(decodeKind(item.kind));
        const blockingTodos = yield* todos.blockingOfItem({
          kind: item.kind,
          dismissed: item.dismissedAt !== null,
          repository: item.repository,
          issue: item.issue,
          pullRequest: item.pullRequest,
        });
        const queue =
          item.kind === readyKind
            ? yield* notices.mergeQueuePlace(item.id)
            : { place: null, size: 0 };
        const action = item.kind === "approval" ? yield* notices.actionOfItem(item.id) : null;
        return {
          id: item.id,
          kind,
          organization: item.organization,
          repository: item.repository,
          workstreamRepository: item.workstreamRepository,
          workstream: item.workstream,
          issue: item.issue,
          title: item.title,
          reason: item.reason,
          text: item.text,
          link: item.link,
          pullRequest: item.pullRequest,
          pullRequestUrl: pullRequestUrl(item),
          reportUrl: item.reportLink,
          time: item.time,
          dismissedAt: item.dismissedAt,
          merging: item.merging !== 0,
          mergeRefusal: item.mergeRefusal,
          questions: item.questions === "" ? [] : yield* database(decodeQuestions(item.questions)),
          answer: item.answer,
          withdrawn: item.withdrawn !== 0,
          action,
          todo: item.kind === "todo" ? yield* todoView(item) : null,
          blockingTodos,
          mergeQueuePlace: queue.place,
          mergeQueueSize: queue.size,
        };
      });

      const itemRecordText = Effect.fn("InboxItems.itemRecordText")(function* (
        verb: string,
        item: typeof InboxItem.Type,
      ) {
        const { name, links } = yield* todos.itemObject(item);
        if (name === "") {
          return { text: `You ${verb} ${itemName(item)}.`, links };
        }
        if (item.pullRequest === 0 && item.title !== "" && name.endsWith(item.title)) {
          return { text: `You ${verb} ${name}.`, links };
        }
        return { text: `You ${verb} ${itemName(item)} of ${name}.`, links };
      });

      const dismissRecord = Effect.fn("InboxItems.dismissRecord")(function* (
        item: typeof InboxItem.Type,
      ) {
        if (item.kind === failedKind) {
          const start = failedMessageStart(item.text);
          return {
            text:
              start === ""
                ? "You dismissed a failed message."
                : `You dismissed the failed message "${start}".`,
            links: [],
          };
        }
        return yield* itemRecordText("dismissed", item);
      });

      const dismissByOwner = Effect.fn("InboxItems.dismissByOwner")(function* (id: number) {
        const found = yield* inbox.get(id);
        if (Option.isNone(found)) {
          return yield* new DatabaseError({ cause: `the Inbox has no item ${id}` });
        }
        const item = found.value;
        const chats = [
          {
            organization: item.organization,
            repository: item.workstreamRepository,
            workstream: item.workstream,
          },
        ];
        if (item.kind === "todo") {
          const result = yield* dieOnGo(todos.dismissTodo(id));
          if (result.status === "refused") {
            return yield* new InboxRefused({ error: result.refused });
          }
          if (result.status === "not_found") {
            return yield* new DatabaseError({ cause: `the Inbox has no item ${id}` });
          }
          const { name, links } = yield* todos.itemObject(item);
          const text = `You dismissed the todo "${item.title}" of ${name}.`;
          yield* goSocket.record({ text, chats, links });
          return text;
        }
        if (item.kind === ownerActionKind && item.dismissedAt === null) {
          return yield* new InboxRefused({
            error: "Mark the action as done. The task waits for it.",
          });
        }
        if (missingKinds.includes(item.kind)) {
          yield* missing.dismissed(item.organization, item.kind);
        }
        yield* dieOnGo(inbox.dismiss(id));
        const { text, links } = yield* dismissRecord(item);
        yield* goSocket.record({ text, chats, links });
        return text;
      });

      const sendAgain = Effect.fn("InboxItems.sendAgain")(function* (id: number) {
        const found = yield* inbox.get(id);
        const noMessage = new InboxRefused({ error: "This item has no message to send again." });
        if (Option.isNone(found)) {
          return yield* noMessage;
        }
        const item = found.value;
        if (item.kind !== failedKind || item.dismissedAt !== null || item.chatMessage === null) {
          return yield* noMessage;
        }
        const outcome = yield* dieOnGo(notices.sendAgainCopy(item.chatMessage));
        if (outcome === "sealed") {
          return yield* new InboxRefused({
            error: "Mobius restarts for an upgrade. Send the message after the restart.",
          });
        }
        if (outcome === "closed") {
          return yield* dismissByOwner(id);
        }
        yield* dieOnGo(inbox.dismiss(id));
        const start = failedMessageStart(item.text);
        const text =
          start === ""
            ? "You sent a failed message again."
            : `You sent the failed message "${start}" again.`;
        yield* goSocket.record({
          text,
          chats: [
            {
              organization: item.organization,
              repository: item.workstreamRepository,
              workstream: item.workstream,
            },
          ],
          links: [],
        });
        return text;
      });

      const format = Effect.fn("InboxItems.format")(function* (id: number) {
        const found = yield* inbox.get(id);
        if (Option.isNone(found)) {
          return yield* new DatabaseError({ cause: `the Inbox has no item ${id}` });
        }
        return yield* dieOnGo(entry(found.value));
      });

      const merge = Effect.fn("InboxItems.merge")(function* (id: number) {
        const found = yield* inbox.get(id);
        if (Option.isNone(found)) {
          return yield* new InboxNotFound({ error: "The Inbox has no such item." });
        }
        const item = found.value;
        const repository = yield* github.repository(item.repository);
        const pull = yield* pullRequest(repository, item.pullRequest);
        if (pull.state !== "open") {
          return yield* new InboxRefused({
            error: `Pull request #${item.pullRequest} is already merged or closed.`,
          });
        }
        const name =
          `PR ${eventRef(item.workstreamRepository, item.repository, item.pullRequest)} ${pull.title}`.trim();
        const record = `You started the merge of ${name}.`;
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* notices
              .approveMerge(id, pull.head.sha)
              .pipe(
                Effect.catchTag("GoSocketError", (error) =>
                  Effect.fail(new InboxRefused({ error: error.message })),
                ),
              );
            yield* goSocket.wakePoll;
            yield* goSocket.record({
              text: record,
              chats: [
                {
                  organization: item.organization,
                  repository: item.workstreamRepository,
                  workstream: item.workstream,
                },
              ],
              links: [
                {
                  text: name,
                  kind: "pull_request",
                  repository: item.repository,
                  number: item.pullRequest,
                  name: "",
                },
              ],
            });
          }),
        );
        return { data: yield* format(id), record };
      });

      const messageOf = Effect.fn("InboxItems.messageOf")(function* (
        text: string,
        body: Attachments,
      ) {
        const files = body.images ?? [];
        const sizes = yield* database(
          Effect.forEach(files, (file) => fs.stat(file.path).pipe(Effect.map((info) => info.size))),
        );
        if (
          files.length > maxImages ||
          files.some((file) => !imageTypes.includes(file.contentType)) ||
          sizes.some((size) => size > BigInt(maxImageSize))
        ) {
          return yield* new BadRequest({
            error: "An image must be PNG, JPEG, GIF or WebP, and a request has at most 4 images.",
          });
        }
        const message: typeof OwnerMessage.Type = {
          text,
          images: yield* database(
            Effect.forEach(files, (file) =>
              fs
                .readFile(file.path)
                .pipe(
                  Effect.map((data) => ({ mimeType: file.contentType, data: Base64.encode(data) })),
                ),
            ),
          ),
          inboxItems: (body.inboxItems ?? []).map((card) => ({ ...card })),
          selections: (body.selections ?? []).map((selection) => ({ ...selection })),
          voice: body.voice === "true",
          voiceSeconds: body.voiceSeconds ?? 0,
        };
        return message;
      });

      // answering counts the answers of the item between their start and the store of their comment id, and it holds the
      // SQLite time in seconds of the newest start. answerClaim holds the start time of the answer of a question until
      // that answer ends. A mark older than a minute is stale: its answer ended with no clear.
      const claimAnswering = (id: number, exclusive: boolean) =>
        database(
          sql<{
            id: number;
          }>`UPDATE inbox_items SET metadata = json_set(metadata, '$.github.answering', json_object('n', coalesce(json_extract(metadata, '$.github.answering.n'), 0) + 1, 'at', CAST(strftime('%s', 'now') AS INTEGER)), '$.github.answerClaim', CAST(strftime('%s', 'now') AS INTEGER))
            WHERE id = ${id}
              AND (${exclusive ? 0 : 1} = 1 OR (dismissed_at IS NULL
                AND coalesce(json_extract(metadata, '$.github.answerClaim'), 0) <= CAST(strftime('%s', 'now') AS INTEGER) - 60))
            RETURNING id`,
        ).pipe(Effect.map((rows) => rows.length > 0));

      const releaseAnswering = (id: number) => sql`UPDATE inbox_items SET metadata =
        CASE WHEN json_extract(metadata, '$.github.answering.n') > 1
          THEN json_set(metadata, '$.github.answering.n', json_extract(metadata, '$.github.answering.n') - 1)
          ELSE json_remove(metadata, '$.github.answering') END
        WHERE id = ${id}`;

      const endAnswering = (id: number, stored: Ref.Ref<boolean>) =>
        Effect.ignore(
          database(
            Effect.gen(function* () {
              if (!(yield* Ref.get(stored))) {
                yield* releaseAnswering(id);
              }
              yield* sql`UPDATE inbox_items SET metadata = json_remove(metadata, '$.github.answerClaim') WHERE id = ${id}`;
            }),
          ),
        );

      const answer = Effect.fn("InboxItems.answer")(function* (id: number, body: AnswerBody) {
        const message = yield* messageOf(unixLines(body.text), body);
        if (
          isEmpty(message.text) &&
          message.images.length === 0 &&
          message.inboxItems.length === 0 &&
          message.selections.length === 0
        ) {
          return yield* new BadRequest({ error: "The text must not be empty." });
        }
        const found = yield* inbox.get(id);
        if (Option.isNone(found)) {
          return yield* new InboxNotFound({ error: "The Inbox has no such item." });
        }
        const item = found.value;
        if (item.kind === questionKind && item.repository === "" && item.issue === 0) {
          if (item.dismissedAt !== null) {
            return yield* new InboxRefused({
              error: "The Coordinator withdrew this question, or the Owner answered it.",
            });
          }
          yield* dieOnGo(notices.postOwnerMessage(id, message));
          yield* database(sql`UPDATE inbox_items SET answer = ${message.text} WHERE id = ${id}`);
          yield* dieOnGo(inbox.dismiss(id));
          const { text, links } = yield* itemRecordText("answered", item);
          yield* goSocket.record({ text, chats: [inboxChat(item)], links });
          return { data: { url: "" }, record: text };
        }
        if (item.issue === 0) {
          return yield* new BadRequest({ error: "The Inbox item has no issue." });
        }
        return yield* Effect.gen(function* () {
          const current = yield* inbox.get(id);
          if (Option.isNone(current)) {
            return yield* new DatabaseError({ cause: `the Inbox has no item ${id}` });
          }
          const latest = current.value;
          if (latest.kind === questionKind && latest.dismissedAt !== null) {
            return yield* new InboxRefused({
              error: "This question is already answered or closed.",
            });
          }
          const markdown = attachmentsMarkdown(message);
          const joined =
            markdown === ""
              ? message.text
              : isEmpty(message.text)
                ? markdown
                : `${markdown}\n\n${message.text}`;
          const written = isEmpty(joined)
            ? `The images of my answer are in the ${latest.workstream === 0 ? "Coordinator" : "Lead"} chat.`
            : joined;
          if (!(yield* claimAnswering(id, latest.kind === questionKind))) {
            return yield* new InboxRefused({
              error: "This question is already answered or closed.",
            });
          }
          const stored = yield* Ref.make(false);
          return yield* Effect.gen(function* () {
            const comment = yield* dieOnGo(
              notices.ownerComment(latest.repository, latest.issue, written),
            );
            if (comment.refused !== "") {
              return yield* new InboxRefused({ error: comment.refused });
            }
            yield* database(
              sql.withTransaction(
                Effect.gen(function* () {
                  yield* sql`UPDATE inbox_items SET metadata = json_insert(metadata, '$.github.answers[#]', CAST(${comment.id} AS INTEGER)) WHERE id = ${id}`;
                  yield* releaseAnswering(id);
                }),
              ),
            );
            yield* Ref.set(stored, true);
            if (
              !isEmpty(message.text) ||
              message.inboxItems.length > 0 ||
              message.selections.length > 0
            ) {
              yield* warn(
                id,
                "display-only message",
                notices.addDisplayOnlyOwnerMessage(id, message),
              );
            }
            if (message.images.length > 0) {
              yield* warn(
                id,
                "message",
                notices.postOwnerMessage(id, {
                  text: `Images of my answer on ${cardReference(latest)}: ${comment.url}`,
                  images: message.images,
                  inboxItems: [],
                  selections: [],
                  voice: false,
                  voiceSeconds: 0,
                }),
              );
            }
            if (latest.kind === questionKind) {
              yield* dieOnGo(
                notices.answerCommentEvents(latest.repository, latest.issue, comment.id),
              );
              yield* dieOnGo(notices.closeQuestionItems(latest.repository, latest.issue));
              yield* database(
                sql`UPDATE inbox_items SET metadata = json_patch(metadata, json_object('github', json_object('handledAnswer', CAST(${comment.id} AS INTEGER)))) WHERE id = ${id}`,
              );
            }
            const { text, links } = yield* itemRecordText("answered", latest);
            yield* goSocket.record({ text, chats: [inboxChat(latest)], links });
            return { data: { url: comment.url }, record: text };
          }).pipe(Effect.ensuring(endAnswering(id, stored)));
        });
      });

      const done = Effect.fn("InboxItems.done")(function* (
        id: number,
        body: Parameters<(typeof InboxItems.Service)["done"]>[1],
      ) {
        const note = unixLines(body.note);
        const message = yield* messageOf(note, body);
        const found = yield* inbox.get(id);
        if (Option.isNone(found)) {
          return yield* new InboxNotFound({ error: "The Inbox has no such item." });
        }
        const item = found.value;
        if (
          (item.kind !== todoKind && item.kind !== ownerActionKind) ||
          item.dismissedAt !== null
        ) {
          return yield* new InboxRefused({
            error: "This item is not an open todo or an open action of the Owner.",
          });
        }
        const plain =
          message.images.length === 0 &&
          message.inboxItems.length === 0 &&
          message.selections.length === 0;
        const addNote = () =>
          plain
            ? isEmpty(note)
              ? Effect.void
              : warn(id, "display-only message", notices.addDisplayOnlyOwnerMessage(id, message))
            : post();
        const post = () => warn(id, "message", notices.postOwnerMessage(id, message));
        const chats = [inboxChat(item)];
        if (item.kind === todoKind) {
          const result = yield* dieOnGo(todos.doneTodo(id, note));
          if (result.status === "refused") {
            return yield* new InboxRefused({ error: result.refused });
          }
          if (result.status === "not_found") {
            return yield* new InboxNotFound({ error: "The Inbox has no such item." });
          }
          yield* isEmpty(note) ? addNote() : post();
          const { name, links } = yield* todos.itemObject(item);
          const text = `You marked the todo "${item.title}" of ${name} as done.`;
          yield* goSocket.record({ text, chats, links });
          return { data: yield* format(id), record: text };
        }
        const action = yield* notices
          .doneOwnerAction(id, note)
          .pipe(Effect.catchTag("GoSocketError", Effect.die));
        if (action.refused !== "") {
          return yield* new InboxRefused({ error: action.refused });
        }
        yield* action.next !== "implementer" && !isEmpty(note) ? post() : addNote();
        const { name, links } = yield* todos.itemObject(item);
        const text = `You marked the action "${action.action}" of ${name} as done.`;
        yield* goSocket.record({ text, chats, links });
        return { data: yield* format(id), record: text };
      });

      return InboxItems.of({
        answer,
        done,
        list: Effect.gen(function* () {
          const items = yield* inbox.open;
          return yield* dieOnGo(Effect.forEach(items, entry));
        }).pipe(Effect.withSpan("InboxItems.list")),
        format,
        dismissByOwner,
        sendAgain,
        merge,
      });
    }),
  );
}
