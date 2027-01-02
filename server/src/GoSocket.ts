import { BunHttpClient } from "@effect/platform-bun";
import { Config, Context, Effect, Layer, Schema } from "effect";
import { McpSchema } from "effect/ai";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import type { Row } from "./transcript/Line.ts";

export const ChatLink = Schema.Struct({
  text: Schema.String,
  kind: Schema.String,
  repository: Schema.String,
  number: Schema.Int,
  name: Schema.String,
});

export const ChatRecord = Schema.Struct({
  text: Schema.String,
  chats: Schema.Array(
    Schema.Struct({
      organization: Schema.String,
      repository: Schema.String,
      workstream: Schema.Int,
    }),
  ),
  links: Schema.Array(ChatLink),
  allOrganizations: Schema.optional(Schema.Boolean),
});

// maxes has the max of each Role. writing has the chat of each chat session that has a turn that writes.
export const AgentsMemory = Schema.Struct({
  maxes: Schema.Record(Schema.String, Schema.Int),
  writing: Schema.Array(
    Schema.Struct({
      organization: Schema.String,
      repository: Schema.String,
      workstream: Schema.Int,
    }),
  ),
});

export const GoTool = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  inputSchema: McpSchema.ToolJson,
});

export const GoToolResult = Schema.Struct({
  content: Schema.String,
  isError: Schema.Boolean,
});

// roles is the text of the roles of the skill for a person. A problem tells why Mobius cannot read the frontmatter or
// metadata.roles of the skill.
export const SkillFolder = Schema.Struct({
  folder: Schema.String,
  description: Schema.String,
  roles: Schema.String,
  problems: Schema.Array(Schema.String),
});

// found is false when the organization has no skill repository.
export const SkillRepository = Schema.Struct({
  found: Schema.Boolean,
  folders: Schema.Array(SkillFolder),
});

const SkillNamesBody = Schema.Struct({ names: Schema.Array(Schema.String) });

const ReplyMessageBody = Schema.Struct({ id: Schema.Int });

const ToolsListBody = Schema.Struct({ tools: Schema.Array(GoTool) });
const TokenBody = Schema.Struct({ token: Schema.String });
const ErrorBody = Schema.Struct({ error: Schema.String });

export const SentField = Schema.Struct({ stays: Schema.Boolean, remaining: Schema.Boolean });

const decodeSentField = HttpClientResponse.schemaBodyJson(SentField);
const decodeAgentsMemory = HttpClientResponse.schemaBodyJson(AgentsMemory);
const decodeToolsList = HttpClientResponse.schemaBodyJson(ToolsListBody);
const decodeToolResult = HttpClientResponse.schemaBodyJson(GoToolResult);
const decodeReplyMessage = HttpClientResponse.schemaBodyJson(ReplyMessageBody);
const decodeToken = HttpClientResponse.schemaBodyJson(TokenBody);
const decodeSkillRepository = HttpClientResponse.schemaBodyJson(SkillRepository);
const decodeChanged = HttpClientResponse.schemaBodyJson(Schema.Struct({ changed: Schema.Int }));
const decodeSkillNames = HttpClientResponse.schemaBodyJson(SkillNamesBody);
const decodeIssueRepository = HttpClientResponse.schemaBodyJson(
  Schema.Struct({ repository: Schema.String, refusal: Schema.String }),
);
const decodeError = HttpClientResponse.schemaBodyJson(ErrorBody);

export const CiTaskRequest = Schema.Struct({
  repository: Schema.String,
  issue: Schema.Int,
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
});

// The incoming change that a Go handler applies.
export const GoIncomingChange = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  field: Schema.String,
  change: Schema.String,
  actor: Schema.String,
  metadata: Schema.String,
});

export class GoSocketFailed extends Schema.TaggedError<GoSocketFailed>()("GoSocketFailed", {
  cause: Schema.Defect(),
}) {}

export class GoSocketError extends Schema.TaggedError<GoSocketError>()("GoSocketError", {
  message: Schema.String,
}) {}

// A failed call after a successful write is logged and does not change the answer of the route.
export class GoSocket extends Context.Service<
  GoSocket,
  {
    readonly publishWorkstreams: Effect.Effect<void>;
    // publishCIStops tells the clients that the stop of a hard break of the CI changed.
    readonly publishCIStops: Effect.Effect<void>;
    readonly publishPauses: Effect.Effect<void>;
    readonly publishSwitches: Effect.Effect<void>;
    // wakePoll makes the poll of Go start before the end of its interval.
    readonly wakePoll: Effect.Effect<void>;
    // folded tells that the row is the first prompt of its session.
    readonly publishTranscriptRow: (row: typeof Row.Type, folded: boolean) => Effect.Effect<void>;
    readonly record: (record: typeof ChatRecord.Type) => Effect.Effect<void>;
    readonly chatMessage: (message: {
      readonly organization: string;
      readonly repository: string;
      readonly workstream: number;
      readonly text: string;
    }) => Effect.Effect<void, GoSocketError>;
    // addReplyMessage adds a chat message of the author and gives its id.
    readonly addReplyMessage: (message: {
      readonly organization: string;
      readonly repository: string;
      readonly workstream: number;
      readonly author: string;
      readonly text: string;
    }) => Effect.Effect<number, GoSocketError>;
    readonly appendReplyMessage: (message: {
      readonly id: number;
      readonly text: string;
    }) => Effect.Effect<void, GoSocketError>;
    // deliver gives the chat message its delivery time, unless it has the time already.
    readonly deliver: (message: number) => Effect.Effect<void, GoSocketError>;
    // sessionEnded tells Go that the row of the session ended. waited tells that the session waited for a pause.
    readonly sessionEnded: (request: {
      readonly session: number;
      readonly waited: boolean;
    }) => Effect.Effect<void, GoSocketError>;
    readonly agentsMemory: Effect.Effect<typeof AgentsMemory.Type, GoSocketError>;
    readonly toolsList: (request: {
      readonly session: string;
      readonly role: string;
    }) => Effect.Effect<ReadonlyArray<typeof GoTool.Type>, GoSocketError>;
    readonly toolsCall: (request: {
      readonly session: string;
      readonly role: string;
      readonly name: string;
      readonly arguments: Schema.JsonObject;
    }) => Effect.Effect<typeof GoToolResult.Type, GoSocketError>;
    readonly ghToken: (session: string) => Effect.Effect<string, GoSocketError>;
    // skillRepository fetches the skill repository of the organization, and gives the skill folders of its default
    // branch in the order of their names.
    readonly skillRepository: (
      organization: string,
    ) => Effect.Effect<typeof SkillRepository.Type, GoSocketError>;
    // skillNamesEver fetches the skill repository of the organization, and gives each skill name that its history ever
    // had. It gives no name when the organization has no skill repository.
    readonly skillNamesEver: (
      organization: string,
    ) => Effect.Effect<ReadonlyArray<string>, GoSocketError>;
    // sendField sends the outgoing change id with a field that Go writes, until P14e-3b and P14e-3c. It gives stays
    // when the change stays pending, and remaining when the change is the create of an issue that is sent, so the
    // later pending changes of the issue go out under the same item lock.
    readonly sendField: (
      repository: string,
      id: number,
    ) => Effect.Effect<typeof SentField.Type, GoSocketError>;
    // applyLevel acts on the live tasks of the Workstream for the level, until P16.
    readonly applyLevel: (
      repository: string,
      number: number,
      level: string,
    ) => Effect.Effect<void, GoSocketError>;
    // setLevel sets the Autopilot level of the Workstream for the Owner and acts on the live tasks, in one step that takes
    // turns with the approval of a paused merge, until P16.
    readonly setLevel: (
      repository: string,
      number: number,
      title: string,
      level: string,
    ) => Effect.Effect<void, GoSocketError>;
    // creatorClosed stores the close event of the Workstream number for its creator Lead, in the order of the chat, and
    // gives it to the Lead, until P20.
    readonly creatorClosed: (
      repository: string,
      number: number,
      creator: number,
      title: string,
      reason: string,
    ) => Effect.Effect<void, GoSocketError>;
    // removeRecurringDirs removes the directories of the recurring tasks with the ids, until P15.
    readonly removeRecurringDirs: (
      ids: ReadonlyArray<number>,
    ) => Effect.Effect<void, GoSocketError>;
    // stopWorkstream stops the Lead and ends the live tasks of the Workstream, until P16.
    readonly stopWorkstream: (
      repository: string,
      number: number,
    ) => Effect.Effect<void, GoSocketError>;
    // dispatchCiTask adds the task of the issue of a CI break in the Workstream, with the Go dispatch, until P18.
    readonly dispatchCiTask: (
      request: typeof CiTaskRequest.Type,
    ) => Effect.Effect<void, GoSocketError>;
    // startCiImplementer starts the Implementer of the dispatched task of the issue of a CI break, until P19.
    readonly startCiImplementer: (
      request: typeof CiTaskRequest.Type,
    ) => Effect.Effect<void, GoSocketError>;
    // applyStateLabels runs the Go handler of the incoming state labels change. repository is the polled repository.
    readonly applyStateLabels: (
      repository: string,
      change: typeof GoIncomingChange.Type,
    ) => Effect.Effect<void, GoSocketError>;
    // addStartedRecord adds the Record "@actor started #N" of the incoming start change of a trusted person.
    readonly addStartedRecord: (
      repository: string,
      change: typeof GoIncomingChange.Type,
    ) => Effect.Effect<void, GoSocketError>;
    // issueRepository gives the repository of the Workstream issues of the organization. The refusal text is not empty
    // when Mobius finds no issue repository for the organization.
    readonly issueRepository: (
      organization: string,
    ) => Effect.Effect<{ readonly repository: string; readonly refusal: string }, GoSocketError>;
    // setCopiedIssueState sets the state of the copied row of the issue, and gives the number of changed rows. Go adds
    // the Lead event project_done when the change closes the last open sub-issue of a Project.
    readonly setCopiedIssueState: (
      repository: string,
      number: number,
      state: string,
    ) => Effect.Effect<number, GoSocketError>;
  }
>()("mobius/server/GoSocket") {
  static readonly make = Effect.gen(function* () {
    const rawClient = (yield* HttpClient.HttpClient).pipe(
      HttpClient.mapRequest(HttpClientRequest.prependUrl("http://go")),
    );
    const client = rawClient.pipe(HttpClient.filterStatusOk);

    const send = (path: string, request: HttpClientRequest.HttpClientRequest) =>
      client.execute(request).pipe(
        Effect.asVoid,
        Effect.mapError((cause) => new GoSocketFailed({ cause })),
        Effect.catchTag("GoSocketFailed", (error) =>
          Effect.logWarning("The call to the Go server failed").pipe(
            Effect.annotateLogs({ path, error: String(error.cause) }),
          ),
        ),
      );

    const postRaw = Effect.fn("GoSocket.post")(function* (path: string, payload: Schema.Json) {
      const request = yield* HttpClientRequest.post(path).pipe(
        HttpClientRequest.bodyJson(payload),
        Effect.mapError(
          (cause) =>
            new GoSocketError({
              message: `The body of ${path} is not valid JSON: ${String(cause)}`,
            }),
        ),
      );
      const response = yield* rawClient
        .execute(request)
        .pipe(Effect.mapError((cause) => new GoSocketError({ message: String(cause) })));
      if (response.status >= 200 && response.status < 300) {
        return response;
      }
      const message = yield* decodeError(response).pipe(
        Effect.map((body) => body.error),
        Effect.catch(() => Effect.succeed(`HTTP ${response.status}`)),
      );
      return yield* new GoSocketError({ message });
    });

    const chatMessage = Effect.fn("GoSocket.chatMessage")(function* (message: {
      readonly organization: string;
      readonly repository: string;
      readonly workstream: number;
      readonly text: string;
    }) {
      yield* postRaw("/internal/chat-message", message);
    });

    const addReplyMessage = Effect.fn("GoSocket.addReplyMessage")(function* (message: {
      readonly organization: string;
      readonly repository: string;
      readonly workstream: number;
      readonly author: string;
      readonly text: string;
    }) {
      const response = yield* postRaw("/internal/reply-messages/add", message);
      const body = yield* decodeReplyMessage(response).pipe(
        Effect.mapError((cause) => new GoSocketError({ message: String(cause) })),
      );
      return body.id;
    });

    const appendReplyMessage = Effect.fn("GoSocket.appendReplyMessage")(function* (message: {
      readonly id: number;
      readonly text: string;
    }) {
      yield* postRaw("/internal/reply-messages/append", message);
    });

    const deliver = Effect.fn("GoSocket.deliver")(function* (message: number) {
      yield* postRaw(`/internal/messages/${message}/deliver`, {});
    });

    const sessionEnded = Effect.fn("GoSocket.sessionEnded")(function* (request: {
      readonly session: number;
      readonly waited: boolean;
    }) {
      yield* postRaw(`/internal/sessions/${request.session}/ended`, { waited: request.waited });
    });

    const agentsMemory = postRaw("/internal/agents/memory", {}).pipe(
      Effect.flatMap((response) =>
        decodeAgentsMemory(response).pipe(
          Effect.mapError((cause) => new GoSocketError({ message: String(cause) })),
        ),
      ),
      Effect.withSpan("GoSocket.agentsMemory"),
    );

    const toolsList = Effect.fn("GoSocket.toolsList")(function* (request: {
      readonly session: string;
      readonly role: string;
    }) {
      const response = yield* postRaw("/internal/tools/list", request);
      const body = yield* decodeToolsList(response).pipe(
        Effect.mapError((cause) => new GoSocketError({ message: String(cause) })),
      );
      return body.tools;
    });

    const toolsCall = Effect.fn("GoSocket.toolsCall")(function* (request: {
      readonly session: string;
      readonly role: string;
      readonly name: string;
      readonly arguments: Schema.JsonObject;
    }) {
      const response = yield* postRaw("/internal/tools/call", request);
      return yield* decodeToolResult(response).pipe(
        Effect.mapError((cause) => new GoSocketError({ message: String(cause) })),
      );
    });

    const ghToken = Effect.fn("GoSocket.ghToken")(function* (session: string) {
      const response = yield* postRaw("/internal/gh-token", { session });
      const body = yield* decodeToken(response).pipe(
        Effect.mapError((cause) => new GoSocketError({ message: String(cause) })),
      );
      return body.token;
    });

    const skillRepository = Effect.fn("GoSocket.skillRepository")(function* (organization: string) {
      const response = yield* postRaw("/internal/skills/read", { organization });
      return yield* decodeSkillRepository(response).pipe(
        Effect.mapError((cause) => new GoSocketError({ message: String(cause) })),
      );
    });

    const skillNamesEver = Effect.fn("GoSocket.skillNamesEver")(function* (organization: string) {
      const response = yield* postRaw("/internal/skills/names", { organization });
      const body = yield* decodeSkillNames(response).pipe(
        Effect.mapError((cause) => new GoSocketError({ message: String(cause) })),
      );
      return body.names;
    });

    const sendField = Effect.fn("GoSocket.sendField")(function* (repository: string, id: number) {
      const response = yield* postRaw("/internal/outgoing/send-field", { repository, id });
      return yield* decodeSentField(response).pipe(
        Effect.mapError((cause) => new GoSocketError({ message: String(cause) })),
      );
    });

    const applyStateLabels = Effect.fn("GoSocket.applyStateLabels")(function* (
      repository: string,
      change: typeof GoIncomingChange.Type,
    ) {
      yield* postRaw("/internal/incoming/apply-state-labels", { repository, change });
    });

    const addStartedRecord = Effect.fn("GoSocket.addStartedRecord")(function* (
      repository: string,
      change: typeof GoIncomingChange.Type,
    ) {
      yield* postRaw("/internal/incoming/started", { repository, change });
    });

    const setCopiedIssueState = Effect.fn("GoSocket.setCopiedIssueState")(function* (
      repository: string,
      number: number,
      state: string,
    ) {
      const response = yield* postRaw("/internal/issues/set-state", { repository, number, state });
      const body = yield* decodeChanged(response).pipe(
        Effect.mapError((cause) => new GoSocketError({ message: String(cause) })),
      );
      return body.changed;
    });

    const issueRepository = Effect.fn("GoSocket.issueRepository")(function* (organization: string) {
      const response = yield* postRaw("/internal/organizations/issue-repository", { organization });
      return yield* decodeIssueRepository(response).pipe(
        Effect.mapError((cause) => new GoSocketError({ message: String(cause) })),
      );
    });

    const dispatchCiTask = Effect.fn("GoSocket.dispatchCiTask")(function* (
      request: typeof CiTaskRequest.Type,
    ) {
      yield* postRaw("/internal/ci-breaks/dispatch", request);
    });

    const startCiImplementer = Effect.fn("GoSocket.startCiImplementer")(function* (
      request: typeof CiTaskRequest.Type,
    ) {
      yield* postRaw("/internal/ci-breaks/start-implementer", request);
    });

    const applyLevel = Effect.fn("GoSocket.applyLevel")(function* (
      repository: string,
      number: number,
      level: string,
    ) {
      yield* postRaw("/internal/workstreams/apply-level", { repository, number, level });
    });

    const setLevel = Effect.fn("GoSocket.setLevel")(function* (
      repository: string,
      number: number,
      title: string,
      level: string,
    ) {
      yield* postRaw("/internal/workstreams/set-level", { repository, number, title, level });
    });

    const creatorClosed = Effect.fn("GoSocket.creatorClosed")(function* (
      repository: string,
      number: number,
      creator: number,
      title: string,
      reason: string,
    ) {
      yield* postRaw("/internal/workstreams/creator-closed", {
        repository,
        number,
        creator,
        title,
        reason,
      });
    });

    const removeRecurringDirs = Effect.fn("GoSocket.removeRecurringDirs")(function* (
      ids: ReadonlyArray<number>,
    ) {
      yield* postRaw("/internal/workstreams/remove-recurring-dirs", { ids });
    });

    const stopWorkstream = Effect.fn("GoSocket.stopWorkstream")(function* (
      repository: string,
      number: number,
    ) {
      yield* postRaw("/internal/workstreams/stop", { repository, number });
    });

    return GoSocket.of({
      publishWorkstreams: send(
        "/internal/publish",
        HttpClientRequest.post("/internal/publish").pipe(
          HttpClientRequest.bodyJsonUnsafe({ workstreams: true }),
        ),
      ),
      publishCIStops: send(
        "/internal/publish",
        HttpClientRequest.post("/internal/publish").pipe(
          HttpClientRequest.bodyJsonUnsafe({ workstreams: false, ciStops: true }),
        ),
      ),
      publishPauses: send(
        "/internal/publish",
        HttpClientRequest.post("/internal/publish").pipe(
          HttpClientRequest.bodyJsonUnsafe({ workstreams: false, pauses: true }),
        ),
      ),
      publishSwitches: send(
        "/internal/publish",
        HttpClientRequest.post("/internal/publish").pipe(
          HttpClientRequest.bodyJsonUnsafe({ workstreams: false, switches: true }),
        ),
      ),
      wakePoll: send("/internal/poll/wake", HttpClientRequest.post("/internal/poll/wake")),
      publishTranscriptRow: (row, folded) =>
        HttpClientRequest.post("/internal/publish").pipe(
          HttpClientRequest.bodyJson({ workstreams: false, transcriptRow: row, folded }),
          Effect.flatMap((request) => send("/internal/publish", request)),
          Effect.catchTag("HttpBodyError", (error) =>
            Effect.logWarning("The transcript row is not valid JSON").pipe(
              Effect.annotateLogs({ error: String(error) }),
            ),
          ),
        ),
      record: (record) =>
        HttpClientRequest.post("/internal/records").pipe(
          HttpClientRequest.bodyJson(record),
          Effect.flatMap((request) => send("/internal/records", request)),
          Effect.catchTag("HttpBodyError", (error) =>
            Effect.logWarning("The record is not valid JSON").pipe(
              Effect.annotateLogs({ error: String(error) }),
            ),
          ),
        ),
      chatMessage,
      addReplyMessage,
      appendReplyMessage,
      deliver,
      sessionEnded,
      agentsMemory,
      toolsList,
      toolsCall,
      ghToken,
      skillRepository,
      skillNamesEver,
      sendField,
      applyStateLabels,
      addStartedRecord,
      setCopiedIssueState,
      issueRepository,
      dispatchCiTask,
      startCiImplementer,
      applyLevel,
      setLevel,
      creatorClosed,
      removeRecurringDirs,
      stopWorkstream,
    });
  });

  static readonly layer = Layer.unwrap(
    Effect.gen(function* () {
      const socket = yield* Config.String("MOBIUS_GO_SOCKET");
      return Layer.effect(GoSocket, GoSocket.make).pipe(
        Layer.provide(BunHttpClient.layerOptions({ unix: socket })),
      );
    }),
  );
}
