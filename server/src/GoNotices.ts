import { BunHttpClient } from "@effect/platform-bun";
import { Config, Context, Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChatInboxItem, ChatSelection, PendingAction } from "./api/Inbox.ts";
import { GoSocketError } from "./GoSocket.ts";

const Withdrawn = Schema.Struct({ withdrawn: Schema.Boolean });
const HasMaintenance = Schema.Struct({ has: Schema.Boolean });
const MergeQueuePlace = Schema.Struct({ place: Schema.NullOr(Schema.Int), size: Schema.Int });
const SendAgainOutcome = Schema.Struct({ outcome: Schema.Literals(["sent", "closed", "sealed"]) });
const ItemAction = Schema.Struct({ action: Schema.NullOr(PendingAction) });
const DoneOwnerAction = Schema.Struct({
  refused: Schema.String,
  action: Schema.String,
  next: Schema.String,
});
const OwnerComment = Schema.Struct({
  refused: Schema.String,
  id: Schema.Int,
  url: Schema.String,
});
const ErrorBody = Schema.Struct({ error: Schema.String });

const decodeWithdrawn = HttpClientResponse.schemaBodyJson(Withdrawn);
const decodeHasMaintenance = HttpClientResponse.schemaBodyJson(HasMaintenance);
const decodeMergeQueuePlace = HttpClientResponse.schemaBodyJson(MergeQueuePlace);
const decodeSendAgainOutcome = HttpClientResponse.schemaBodyJson(SendAgainOutcome);
const decodeItemAction = HttpClientResponse.schemaBodyJson(ItemAction);
const decodeDoneOwnerAction = HttpClientResponse.schemaBodyJson(DoneOwnerAction);
const decodeOwnerComment = HttpClientResponse.schemaBodyJson(OwnerComment);
const decodeError = HttpClientResponse.schemaBodyJson(ErrorBody);

export const OwnerMessage = Schema.Struct({
  text: Schema.String,
  images: Schema.Array(Schema.Struct({ mimeType: Schema.String, data: Schema.String })),
  inboxItems: Schema.Array(ChatInboxItem),
  selections: Schema.Array(ChatSelection),
  voice: Schema.Boolean,
  voiceSeconds: Schema.Int,
});

export class GoNotFound extends Schema.TaggedError<GoNotFound>()("GoNotFound", {
  message: Schema.String,
}) {}

const failed = <E>(cause: E) => new GoSocketError({ message: String(cause) });

const answerMessage = (response: HttpClientResponse.HttpClientResponse) =>
  decodeError(response).pipe(
    Effect.map((body) => body.error),
    Effect.catch(() => Effect.succeed(`HTTP ${response.status}`)),
  );

// The Go program keeps the Lead events, the outgoing GitHub changes and the live changes.
export class GoNotices extends Context.Service<
  GoNotices,
  {
    readonly publishInbox: (id: number) => Effect.Effect<void>;
    readonly publishMessage: (id: number) => Effect.Effect<void>;
    readonly publishUnread: (key: {
      readonly organization: string;
      readonly repository: string;
      readonly workstream: number;
    }) => Effect.Effect<void>;
    // sendLabels sends the outgoing change id of the state labels. A repository that the Mobius App cannot reach keeps
    // the change pending.
    readonly sendLabels: (repository: string, id: number) => Effect.Effect<void, GoSocketError>;
    // withMergeLock runs the set of the merge state of the open ready for review Inbox items of the issue while Go
    // holds its merge lock.
    readonly withMergeLock: (request: {
      readonly repository: string;
      readonly issue: number;
      readonly merging: number;
      readonly reason: string;
    }) => Effect.Effect<void, GoSocketError>;
    // mergeQueuePlace gives the place from 1 and the size of the merge queue of the task of the ready for review item.
    // The place is null when the task is not in the queue.
    readonly mergeQueuePlace: (
      id: number,
    ) => Effect.Effect<typeof MergeQueuePlace.Type, GoSocketError>;
    // actionOfItem gives the action of the approval item, or null when the call stopped before it linked the item.
    readonly actionOfItem: (
      id: number,
    ) => Effect.Effect<typeof PendingAction.Type | null, GoSocketError>;
    // sendAgainCopy cancels the waiting chat message and adds its copy to the chat. It gives closed for a message that
    // is delivered or cancelled already, and sealed while Mobius restarts for an upgrade. The copy is added only for
    // sent.
    readonly sendAgainCopy: (
      message: number,
    ) => Effect.Effect<typeof SendAgainOutcome.Type.outcome, GoSocketError>;
    // approveMerge checks the open ready for review item, approves the commit of its pull request with the user token
    // of the Owner, and marks the item as merging, as one step under the merge lock of Go. A refusal and a failure give
    // an error whose message is the text for the Owner.
    readonly approveMerge: (id: number, commit: string) => Effect.Effect<void, GoSocketError>;
    // withAnswerLock calls runLocked of the Inbox items with the token while Go holds the lock of the answers of the
    // Owner, which the poll read of the comments shares.
    readonly withAnswerLock: (token: string) => Effect.Effect<void, GoSocketError>;
    // ownerComment posts the comment on the issue with the user token of the Owner. The refusal text is not empty when
    // the Mobius App cannot reach the repository, or when the Owner did not authorize it.
    readonly ownerComment: (
      repository: string,
      issue: number,
      body: string,
    ) => Effect.Effect<typeof OwnerComment.Type, GoSocketError>;
    // answerCommentEvents gives the Lead and the task of the issue the comment as the poll does when it reads it.
    readonly answerCommentEvents: (
      repository: string,
      issue: number,
      comment: number,
    ) => Effect.Effect<void, GoSocketError>;
    // closeQuestionItems dismisses the open question items of the issue.
    readonly closeQuestionItems: (
      repository: string,
      issue: number,
    ) => Effect.Effect<void, GoSocketError>;
    // postOwnerMessage adds the message as a message of the Owner with the card of the Inbox item to its chat. The agent
    // of the chat gets it. The images have Base64 data.
    readonly postOwnerMessage: (
      id: number,
      message: typeof OwnerMessage.Type,
    ) => Effect.Effect<void, GoSocketError>;
    // addDisplayOnlyOwnerMessage adds the message without its images as a message of the Owner with the card of the
    // Inbox item to its chat. No agent gets it.
    readonly addDisplayOnlyOwnerMessage: (
      id: number,
      message: typeof OwnerMessage.Type,
    ) => Effect.Effect<void, GoSocketError>;
    // doneOwnerAction starts the next step of the task of the open owner action Inbox item, closes its action and
    // dismisses the item. It gives the refusal text, or an empty text with the action and the next step.
    readonly doneOwnerAction: (
      id: number,
      note: string,
    ) => Effect.Effect<typeof DoneOwnerAction.Type, GoSocketError>;
    // addStopEvent adds the Lead event of the stop notice of the task, with the links of the names that text has.
    readonly addStopEvent: (event: {
      readonly task: number;
      readonly title: string;
      readonly kind: string;
      readonly text: string;
    }) => Effect.Effect<void, GoSocketError>;
    // postComment adds a comment on the issue or the pull request as an outgoing change, and sends it. It fails with
    // GoNotFound when GitHub answers 404 or 410.
    readonly postComment: (
      repository: string,
      number: number,
      text: string,
    ) => Effect.Effect<void, GoSocketError | GoNotFound>;
    readonly hasMaintenance: (organization: string) => Effect.Effect<boolean, GoSocketError>;
    // withdrawAction gives false when the action runs or the Owner decided it.
    readonly withdrawAction: (id: number) => Effect.Effect<boolean, GoSocketError>;
    // approveWaitingTask approves the pull request of the waiting task for the merge when it is ready and its
    // Workstream has a merge level.
    readonly approveWaitingTask: (task: number) => Effect.Effect<void, GoSocketError>;
  }
>()("mobius/server/GoNotices") {
  static readonly make = Effect.gen(function* () {
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.mapRequest(HttpClientRequest.prependUrl("http://go")),
    );

    const send = Effect.fn("GoNotices.send")(function* (path: string, payload: Schema.Json) {
      const request = yield* HttpClientRequest.post(path).pipe(
        HttpClientRequest.bodyJson(payload),
        Effect.mapError(failed),
      );
      return yield* client.execute(request).pipe(Effect.mapError(failed));
    });

    const post = Effect.fn("GoNotices.post")(function* (path: string, payload: Schema.Json) {
      const response = yield* send(path, payload);
      if (response.status >= 200 && response.status < 300) {
        return response;
      }
      return yield* new GoSocketError({ message: yield* answerMessage(response) });
    });

    const postComment = Effect.fn("GoNotices.postComment")(function* (
      repository: string,
      number: number,
      text: string,
    ) {
      const response = yield* send("/internal/comments/post", { repository, number, text });
      if (response.status >= 200 && response.status < 300) {
        return;
      }
      const message = yield* answerMessage(response);
      return yield* response.status === 404
        ? new GoNotFound({ message })
        : new GoSocketError({ message });
    });

    const publish = (payload: Schema.Json) =>
      post("/internal/publish", payload).pipe(
        Effect.asVoid,
        Effect.catchTag("GoSocketError", (error) =>
          Effect.logWarning("The publish call to the Go server failed").pipe(
            Effect.annotateLogs({ error: error.message }),
          ),
        ),
      );

    return GoNotices.of({
      publishInbox: (id) => publish({ workstreams: false, inbox: id }),
      publishMessage: (id) => publish({ workstreams: false, message: id }),
      publishUnread: (key) => publish({ workstreams: false, unread: key }),
      sendLabels: (repository, id) =>
        post("/internal/outgoing/send-labels", { repository, id }).pipe(Effect.asVoid),
      withMergeLock: (request) =>
        post("/internal/inbox/with-merge-lock", request).pipe(Effect.asVoid),
      mergeQueuePlace: (id) =>
        post("/internal/inbox/merge-queue-place", { id }).pipe(
          Effect.flatMap((response) =>
            decodeMergeQueuePlace(response).pipe(Effect.mapError(failed)),
          ),
        ),
      actionOfItem: (id) =>
        post("/internal/inbox/action", { id }).pipe(
          Effect.flatMap((response) => decodeItemAction(response).pipe(Effect.mapError(failed))),
          Effect.map((answer) => answer.action),
        ),
      sendAgainCopy: (message) =>
        post("/internal/inbox/send-again", { id: message }).pipe(
          Effect.flatMap((response) =>
            decodeSendAgainOutcome(response).pipe(Effect.mapError(failed)),
          ),
          Effect.map((answer) => answer.outcome),
        ),
      approveMerge: (id, commit) =>
        post("/internal/inbox/approve-merge", { id, commit }).pipe(Effect.asVoid),
      withAnswerLock: (token) =>
        post("/internal/inbox/with-answer-lock", { token }).pipe(Effect.asVoid),
      ownerComment: (repository, issue, body) =>
        post("/internal/inbox/owner-comment", { repository, issue, body }).pipe(
          Effect.flatMap((response) => decodeOwnerComment(response).pipe(Effect.mapError(failed))),
        ),
      answerCommentEvents: (repository, issue, comment) =>
        post("/internal/inbox/answer-comment-events", { repository, issue, comment }).pipe(
          Effect.asVoid,
        ),
      closeQuestionItems: (repository, issue) =>
        post("/internal/inbox/close-question-items", { repository, issue }).pipe(Effect.asVoid),
      postOwnerMessage: (id, message) =>
        post("/internal/inbox/post-owner-message", { id, ...message }).pipe(Effect.asVoid),
      addDisplayOnlyOwnerMessage: (id, message) =>
        post("/internal/inbox/add-display-only-owner-message", { id, ...message }).pipe(
          Effect.asVoid,
        ),
      doneOwnerAction: (id, note) =>
        post("/internal/inbox/done-owner-action", { id, note }).pipe(
          Effect.flatMap((response) =>
            decodeDoneOwnerAction(response).pipe(Effect.mapError(failed)),
          ),
        ),
      addStopEvent: (event) => post("/internal/lead-events/stop", event).pipe(Effect.asVoid),
      postComment,
      hasMaintenance: (organization) =>
        post("/internal/maintenance", { organization }).pipe(
          Effect.flatMap((response) =>
            decodeHasMaintenance(response).pipe(Effect.mapError(failed)),
          ),
          Effect.map((answer) => answer.has),
        ),
      withdrawAction: (id) =>
        post("/internal/actions/withdraw", { id }).pipe(
          Effect.flatMap((response) => decodeWithdrawn(response).pipe(Effect.mapError(failed))),
          Effect.map((answer) => answer.withdrawn),
        ),
      approveWaitingTask: (task) =>
        post("/internal/tasks/approve-waiting", { task }).pipe(Effect.asVoid),
    });
  });

  static readonly layer = Layer.unwrap(
    Effect.gen(function* () {
      const socket = yield* Config.String("MOBIUS_GO_SOCKET");
      return Layer.effect(GoNotices, GoNotices.make).pipe(
        Layer.provide(BunHttpClient.layerOptions({ unix: socket })),
      );
    }),
  );
}
