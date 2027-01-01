import { Effect, Schema } from "effect";
import { Multipart } from "effect/http";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";
import { BadRequestBody, QueryErrors } from "./Usage.ts";
import { Envelope, errorBody } from "./Wire.ts";

export class InboxRefused extends Schema.TaggedError<InboxRefused>()("InboxRefused", {
  error: Schema.String,
}) {}
export const InboxRefusedBody = errorBody("InboxRefused", InboxRefused, 409);

export class InboxNotFound extends Schema.TaggedError<InboxNotFound>()("InboxNotFound", {
  error: Schema.String,
}) {}
export const InboxNotFoundBody = errorBody("InboxNotFound", InboxNotFound, 404);

export const InboxKind = Schema.Literals([
  "question",
  "Lead failed",
  "ready for review",
  "stopped",
  "lost",
  "full disk",
  "approval",
  "todo",
  "access check",
  "tool upgrade",
  "owner action",
  "missing maintenance",
  "missing skills",
]);

const QuestionOption = Schema.Struct({ title: Schema.String, details: Schema.String });

export const Question = Schema.Struct({
  text: Schema.String,
  multiple: Schema.Boolean,
  options: Schema.Array(QuestionOption),
});

const ActionLabel = Schema.Struct({ name: Schema.String, color: Schema.String });

const ActionArgument = Schema.Struct({
  name: Schema.String,
  value: Schema.String,
  labels: Schema.Array(ActionLabel),
});

const ActionSender = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  title: Schema.String,
});

// The action of an approval item, as the Go program formats it.
export const PendingAction = Schema.Struct({
  id: Schema.Int,
  role: Schema.Literals(["coordinator", "lead", "triager"]),
  tool: Schema.String,
  arguments: Schema.Array(ActionArgument),
  state: Schema.Literals(["pending", "done", "rejected", "replaced", "withdrawn"]),
  error: Schema.String,
  result: Schema.String,
  message: Schema.String,
  time: Schema.String,
  oldTitle: Schema.String,
  oldBrief: Schema.String,
  oldRecurringText: Schema.String,
  oldRecurringCron: Schema.String,
  decidedAt: Schema.NullOr(Schema.String),
  sender: Schema.NullOr(ActionSender),
});

const InboxTodo = Schema.Struct({
  kind: Schema.String,
  name: Schema.String,
  path: Schema.String,
  line: Schema.Int,
  reason: Schema.String,
  mandatory: Schema.Boolean,
  note: Schema.String,
  dismissable: Schema.Boolean,
  afterMerge: Schema.Boolean,
});

// The item of the Inbox as the web client and the live events show it.
export const InboxEntry = Schema.Struct({
  id: Schema.Int,
  kind: InboxKind,
  organization: Schema.String,
  repository: Schema.String,
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
  issue: Schema.Int,
  title: Schema.String,
  reason: Schema.String,
  text: Schema.String,
  link: Schema.String,
  pullRequest: Schema.Int,
  pullRequestUrl: Schema.String,
  reportUrl: Schema.String,
  time: Schema.String,
  dismissedAt: Schema.NullOr(Schema.String),
  merging: Schema.Boolean,
  mergeRefusal: Schema.String,
  questions: Schema.Array(Question),
  answer: Schema.String,
  withdrawn: Schema.Boolean,
  action: Schema.NullOr(PendingAction),
  todo: Schema.NullOr(InboxTodo),
  blockingTodos: Schema.Array(Schema.Int),
  mergeQueuePlace: Schema.NullOr(Schema.Int),
  mergeQueueSize: Schema.Int,
});

export const InboxItem = Schema.Struct({
  id: Schema.Int,
  kind: Schema.String,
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
  dismissedAt: Schema.NullOr(Schema.String),
  reportLink: Schema.String,
  chatMessage: Schema.NullOr(Schema.Int),
  merging: Schema.Int,
  mergeRefusal: Schema.String,
  questions: Schema.String,
  answer: Schema.String,
  withdrawn: Schema.Int,
  metadata: Schema.String,
  answeredInChat: Schema.Int,
});

// A new item has the kind and the texts. The Inbox adds the time. merging is 0 for an item that is not merging.
export const NewInboxItem = Schema.Struct({
  kind: Schema.String,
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
  merging: Schema.Int,
  questions: Schema.String,
  chatMessage: Schema.optional(Schema.Int),
});

export const AskedQuestion = Schema.Struct({
  organization: Schema.String,
  repository: Schema.String,
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
  issue: Schema.Int,
  title: Schema.String,
  text: Schema.String,
  questions: Schema.String,
  link: Schema.String,
  comment: Schema.String,
});

const done = Schema.Struct({});
const IssueRequest = Schema.Struct({ repository: Schema.String, issue: Schema.Int });
const Items = Schema.Struct({ items: Schema.Array(InboxItem) });

export class InboxApiGroup extends HttpApiGroup.make("inbox").add(
  HttpApiEndpoint.post("addInboxItem", "/internal/inbox/add", {
    payload: NewInboxItem,
    success: InboxItem,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("askQuestion", "/internal/inbox/ask", {
    payload: AskedQuestion,
    success: Schema.Struct({ comment: Schema.Int, labels: Schema.Int }),
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("dismissInboxItem", "/internal/inbox/dismiss", {
    payload: Schema.Struct({ id: Schema.Int }),
    success: done,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("dismissIssueItems", "/internal/inbox/dismiss-issue-items", {
    payload: Schema.Struct({ ...IssueRequest.fields, kinds: Schema.Array(Schema.String) }),
    success: done,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("openIssueItems", "/internal/inbox/open-issue-items", {
    payload: Schema.Struct({ ...IssueRequest.fields, kinds: Schema.Array(Schema.String) }),
    success: Items,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("hasOpenQuestion", "/internal/inbox/has-open-question", {
    payload: IssueRequest,
    success: Schema.Struct({ has: Schema.Boolean }),
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("reopenStoppedItem", "/internal/inbox/reopen-stopped", {
    payload: Schema.Struct({ id: Schema.Int }),
    success: done,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("closeInboxItems", "/internal/inbox/close", {
    payload: Schema.Struct({ repository: Schema.String }),
    success: done,
    error: [GitHubError, UnknownRepository, DatabaseError],
  }),
  HttpApiEndpoint.post("mergingPullRequests", "/internal/inbox/merging-pull-requests", {
    payload: Schema.Struct({ repository: Schema.String }),
    success: Schema.Struct({ numbers: Schema.Array(Schema.Int) }),
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("openReadyItems", "/internal/inbox/open-ready-items", {
    payload: IssueRequest,
    success: Items,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("setMergeItems", "/internal/inbox/set-merge", {
    payload: Schema.Struct({
      ...IssueRequest.fields,
      merging: Schema.Int,
      reason: Schema.String,
      unchangedFrom: Schema.optional(Schema.String),
    }),
    success: Schema.Struct({ applied: Schema.Boolean }),
    error: DatabaseError,
  }),
) {}

const RecordBody = Schema.Struct({ record: Schema.String });

// A part that lacks a field has its empty value, as the Go program reads it.
const text = Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("")));
const number = Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0)));

export const ChatInboxItem = Schema.Struct({
  reference: text,
  title: text,
  reason: text,
  link: text,
});

export const ChatSelection = Schema.Struct({
  source: Schema.Literals(["task", "message", "brief", "inbox"]),
  text: Schema.String.check(Schema.isMinLength(1)),
  context: text,
  reference: text,
  link: text,
  part: text,
  messageId: number,
  messageAuthor: text,
});

const jsonParts = <S extends Schema.Top>(part: S) =>
  Schema.toCodecArrayFromSingle(Schema.Array(Schema.fromJsonString(part)));

export const maxImageSize = 5 * 1024 * 1024;
export const maxImages = 4;

// The fields of a multipart request with attachments. Each Inbox item and each selection is one part with a JSON
// object, in order.
export const AttachmentParts = {
  images: Schema.optional(Multipart.FilesSchema),
  inboxItems: Schema.optional(jsonParts(ChatInboxItem)),
  selections: Schema.optional(jsonParts(ChatSelection)),
  voice: Schema.optional(Schema.Literals(["true", "false"])),
  voiceSeconds: Schema.optional(Schema.NumberFromString.pipe(Schema.decodeTo(Schema.Int))),
};

// A request has at most 4 images, and 1 MB for the text and the multipart headers. The handler checks the size of each image.
const DoneBody = Schema.Union([
  Schema.Struct({ note: Schema.String, ...AttachmentParts }),
  Schema.instanceOf(FormData),
]).pipe(
  HttpApiSchema.asMultipart({
    maxFileSize: maxImages * maxImageSize + 1024 * 1024,
    maxTotalSize: maxImages * maxImageSize + 1024 * 1024,
  }),
);

const AnswerBody = Schema.Union([
  Schema.Struct({ text, ...AttachmentParts }),
  Schema.instanceOf(FormData),
]).pipe(
  HttpApiSchema.asMultipart({
    maxFileSize: maxImages * maxImageSize + 1024 * 1024,
    maxTotalSize: maxImages * maxImageSize + 1024 * 1024,
  }),
);

export class InboxItemsApiGroup extends HttpApiGroup.make("inboxItems")
  .add(
    HttpApiEndpoint.get("listInbox", "/api/inbox", {
      success: Envelope(Schema.Array(InboxEntry)),
      error: DatabaseError,
    }),
    HttpApiEndpoint.post("dismissInboxItemByOwner", "/api/inbox/:id/dismiss", {
      params: { id: Schema.NumberFromString.pipe(Schema.decodeTo(Schema.Int)) },
      success: RecordBody,
      error: [BadRequestBody, InboxRefusedBody, GitHubError, UnknownRepository, DatabaseError],
    }),
    HttpApiEndpoint.post("sendInboxItemAgain", "/api/inbox/:id/send", {
      params: { id: Schema.NumberFromString.pipe(Schema.decodeTo(Schema.Int)) },
      success: RecordBody,
      error: [BadRequestBody, InboxRefusedBody, GitHubError, UnknownRepository, DatabaseError],
    }),
    HttpApiEndpoint.post("mergeInboxItem", "/api/inbox/:id/merge", {
      params: { id: Schema.NumberFromString.pipe(Schema.decodeTo(Schema.Int)) },
      success: Schema.Struct({ data: InboxEntry, record: Schema.String }),
      error: [
        BadRequestBody,
        InboxNotFoundBody,
        InboxRefusedBody,
        GitHubError,
        UnknownRepository,
        DatabaseError,
      ],
    }),
    HttpApiEndpoint.post("doneInboxItem", "/api/inbox/:id/done", {
      params: { id: Schema.NumberFromString.pipe(Schema.decodeTo(Schema.Int)) },
      payload: DoneBody,
      success: Schema.Struct({ data: InboxEntry, record: Schema.String }),
      error: [
        BadRequestBody,
        InboxNotFoundBody,
        InboxRefusedBody,
        GitHubError,
        UnknownRepository,
        DatabaseError,
      ],
    }),
    HttpApiEndpoint.post("answerInboxItem", "/api/inbox/:id/answer", {
      params: { id: Schema.NumberFromString.pipe(Schema.decodeTo(Schema.Int)) },
      payload: AnswerBody,
      success: Schema.Struct({
        data: Schema.Struct({ url: Schema.String }),
        record: Schema.String,
      }),
      error: [
        BadRequestBody,
        InboxNotFoundBody,
        InboxRefusedBody,
        GitHubError,
        UnknownRepository,
        DatabaseError,
      ],
    }),
    HttpApiEndpoint.post("runAnswerLocked", "/internal/inbox/answer-locked", {
      payload: Schema.Struct({ token: Schema.String }),
      success: done,
      error: DatabaseError,
    }),
    HttpApiEndpoint.post("formatInboxItem", "/internal/inbox/format", {
      payload: Schema.Struct({ id: Schema.Int }),
      success: InboxEntry,
      error: DatabaseError,
    }),
  )
  .middleware(QueryErrors) {}
