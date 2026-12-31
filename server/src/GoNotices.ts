import { BunHttpClient } from "@effect/platform-bun";
import { Config, Context, Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { GoSocketError } from "./GoSocket.ts";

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
});

const OpenItems = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({ id: Schema.Int, organization: Schema.String, title: Schema.String }),
  ),
});
const Withdrawn = Schema.Struct({ withdrawn: Schema.Boolean });
const AddedQuestion = Schema.Struct({ id: Schema.Int });
const HasMaintenance = Schema.Struct({ has: Schema.Boolean });
const ErrorBody = Schema.Struct({ error: Schema.String });

const decodeOpenItems = HttpClientResponse.schemaBodyJson(OpenItems);
const decodeAddedQuestion = HttpClientResponse.schemaBodyJson(AddedQuestion);
const decodeWithdrawn = HttpClientResponse.schemaBodyJson(Withdrawn);
const decodeHasMaintenance = HttpClientResponse.schemaBodyJson(HasMaintenance);
const decodeError = HttpClientResponse.schemaBodyJson(ErrorBody);

export class GoNotFound extends Schema.TaggedError<GoNotFound>()("GoNotFound", {
  message: Schema.String,
}) {}

const failed = <E>(cause: E) => new GoSocketError({ message: String(cause) });

const answerMessage = (response: HttpClientResponse.HttpClientResponse) =>
  decodeError(response).pipe(
    Effect.map((body) => body.error),
    Effect.catch(() => Effect.succeed(`HTTP ${response.status}`)),
  );

// The Go program keeps the Inbox, the Lead events and the outgoing GitHub changes.
export class GoNotices extends Context.Service<
  GoNotices,
  {
    // openInboxItems gives the Inbox items of kind that the Owner did not dismiss.
    readonly openInboxItems: (
      kind: string,
    ) => Effect.Effect<(typeof OpenItems.Type)["items"], GoSocketError>;
    readonly addInboxItem: (item: typeof NewInboxItem.Type) => Effect.Effect<void, GoSocketError>;
    // publishInboxItem sends the item to the listeners again, unless the Owner dismissed it.
    readonly publishInboxItem: (id: number) => Effect.Effect<void, GoSocketError>;
    // publishReadyItems sends each open ready for review item of the task to the listeners again.
    readonly publishReadyItems: (task: number) => Effect.Effect<void, GoSocketError>;
    readonly dismissInboxItem: (id: number) => Effect.Effect<void, GoSocketError>;
    // dismissIssueItems dismisses each open Inbox item of the kind on the issue.
    readonly dismissIssueItems: (
      repository: string,
      issue: number,
      kind: string,
    ) => Effect.Effect<void, GoSocketError>;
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
    // addQuestion adds the question item of the Coordinator with its chat message, and gives its id. questions is the
    // stored JSON of the questions, or an empty text.
    readonly addQuestion: (question: {
      readonly organization: string;
      readonly title: string;
      readonly reason: string;
      readonly text: string;
      readonly questions: string;
    }) => Effect.Effect<number, GoSocketError>;
    readonly withdrawQuestion: (id: number) => Effect.Effect<void, GoSocketError>;
    // withdrawAction gives false when the action runs or the Owner decided it.
    readonly withdrawAction: (id: number) => Effect.Effect<boolean, GoSocketError>;
    // setMergeItems sets merging and the reason on each open ready for review item of the issue of the repository, and
    // ends merging on dismissed items.
    readonly setMergeItems: (
      repository: string,
      issue: number,
      merging: number,
      reason: string,
    ) => Effect.Effect<void, GoSocketError>;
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

    return GoNotices.of({
      openInboxItems: (kind) =>
        post("/internal/inbox/open", { kind }).pipe(
          Effect.flatMap((response) => decodeOpenItems(response).pipe(Effect.mapError(failed))),
          Effect.map((answer) => answer.items),
        ),
      addInboxItem: (item) => post("/internal/inbox/add", item).pipe(Effect.asVoid),
      publishInboxItem: (id) => post("/internal/inbox/publish", { id }).pipe(Effect.asVoid),
      publishReadyItems: (task) =>
        post("/internal/inbox/publish-ready", { task }).pipe(Effect.asVoid),
      dismissInboxItem: (id) => post("/internal/inbox/dismiss", { id }).pipe(Effect.asVoid),
      dismissIssueItems: (repository, issue, kind) =>
        post("/internal/inbox/dismiss-issue-items", { repository, issue, kind }).pipe(
          Effect.asVoid,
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
      addQuestion: (question) =>
        post("/internal/inbox/add-question", question).pipe(
          Effect.flatMap((response) => decodeAddedQuestion(response).pipe(Effect.mapError(failed))),
          Effect.map((answer) => answer.id),
        ),
      withdrawQuestion: (id) =>
        post("/internal/inbox/withdraw-question", { id }).pipe(Effect.asVoid),
      withdrawAction: (id) =>
        post("/internal/actions/withdraw", { id }).pipe(
          Effect.flatMap((response) => decodeWithdrawn(response).pipe(Effect.mapError(failed))),
          Effect.map((answer) => answer.withdrawn),
        ),
      setMergeItems: (repository, issue, merging, reason) =>
        post("/internal/inbox/merge-items", { repository, issue, merging, reason }).pipe(
          Effect.asVoid,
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
