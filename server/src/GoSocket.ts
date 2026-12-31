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

const MemoryBody = Schema.Struct({ text: Schema.String });

const SkillNamesBody = Schema.Struct({ names: Schema.Array(Schema.String) });

const ReplyMessageBody = Schema.Struct({ id: Schema.Int });

const ToolsListBody = Schema.Struct({ tools: Schema.Array(GoTool) });
const TokenBody = Schema.Struct({ token: Schema.String });
const ErrorBody = Schema.Struct({ error: Schema.String });
const TriagingBody = Schema.Struct({ triaging: Schema.Boolean });

const decodeAgentsMemory = HttpClientResponse.schemaBodyJson(AgentsMemory);
const decodeToolsList = HttpClientResponse.schemaBodyJson(ToolsListBody);
const decodeToolResult = HttpClientResponse.schemaBodyJson(GoToolResult);
const decodeReplyMessage = HttpClientResponse.schemaBodyJson(ReplyMessageBody);
const decodeToken = HttpClientResponse.schemaBodyJson(TokenBody);
const decodeSkillRepository = HttpClientResponse.schemaBodyJson(SkillRepository);
const decodeMemory = HttpClientResponse.schemaBodyJson(MemoryBody);
const decodeSkillNames = HttpClientResponse.schemaBodyJson(SkillNamesBody);
const decodeTriaging = HttpClientResponse.schemaBodyJson(TriagingBody);
const decodeError = HttpClientResponse.schemaBodyJson(ErrorBody);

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
    // readMemory gives the text of a memory file of the repository. A file that does not exist gives an empty text.
    readonly readMemory: (repository: string, file: string) => Effect.Effect<string, GoSocketError>;
    readonly stopTriager: (
      repository: string,
      number: number,
    ) => Effect.Effect<void, GoSocketError>;
    readonly restartTriager: (
      repository: string,
      number: number,
    ) => Effect.Effect<void, GoSocketError>;
    // triaging tells if the open issue that is no bucket has the triage state and no Workstream.
    readonly triaging: (issue: {
      readonly repository: string;
      readonly number: number;
      readonly state: string;
      readonly labels: ReadonlyArray<string>;
    }) => Effect.Effect<boolean, GoSocketError>;
    // sendOutgoing sends the outgoing change id and each older pending change of its item.
    readonly sendOutgoing: (repository: string, id: number) => Effect.Effect<void, GoSocketError>;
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

    const readMemory = Effect.fn("GoSocket.readMemory")(function* (
      repository: string,
      file: string,
    ) {
      const response = yield* postRaw("/internal/memory/read", { repository, file });
      const body = yield* decodeMemory(response).pipe(
        Effect.mapError((cause) => new GoSocketError({ message: String(cause) })),
      );
      return body.text;
    });

    const stopTriager = Effect.fn("GoSocket.stopTriager")(function* (
      repository: string,
      number: number,
    ) {
      yield* postRaw("/internal/triager/stop", { repository, number });
    });

    const restartTriager = Effect.fn("GoSocket.restartTriager")(function* (
      repository: string,
      number: number,
    ) {
      yield* postRaw("/internal/triager/restart", { repository, number });
    });

    const triaging = Effect.fn("GoSocket.triaging")(function* (issue: {
      readonly repository: string;
      readonly number: number;
      readonly state: string;
      readonly labels: ReadonlyArray<string>;
    }) {
      const response = yield* postRaw("/internal/triager/triaging", issue);
      const body = yield* decodeTriaging(response).pipe(
        Effect.mapError((cause) => new GoSocketError({ message: String(cause) })),
      );
      return body.triaging;
    });

    const sendOutgoing = Effect.fn("GoSocket.sendOutgoing")(function* (
      repository: string,
      id: number,
    ) {
      yield* postRaw("/internal/outgoing/send", { repository, id });
    });

    return GoSocket.of({
      publishWorkstreams: send(
        "/internal/publish",
        HttpClientRequest.post("/internal/publish").pipe(
          HttpClientRequest.bodyJsonUnsafe({ workstreams: true }),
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
      readMemory,
      stopTriager,
      restartTriager,
      triaging,
      sendOutgoing,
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
