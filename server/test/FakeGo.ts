import { BunHttpServer } from "@effect/platform-bun";
import { Effect, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { AgentsMemory, ChatRecord, GoTool, GoToolResult } from "../src/GoSocket.ts";
import { Row } from "../src/transcript/Line.ts";

const Publish = Schema.Struct({
  workstreams: Schema.Boolean,
  transcriptRow: Schema.optional(Row),
});
const ToolsListRequest = Schema.Struct({ session: Schema.String, role: Schema.String });
const ToolsCallRequest = Schema.Struct({
  session: Schema.String,
  role: Schema.String,
  name: Schema.String,
  arguments: Schema.Record(Schema.String, Schema.Json),
});
const GhTokenRequest = Schema.Struct({ session: Schema.String });
const BackgroundRequest = Schema.Struct({ running: Schema.Boolean });

const SessionRoutes = [
  "slot-start",
  "slot-inputs",
  "slot-wait",
  "slot-taken",
  "node",
  "copy-skills",
  "open-inputs",
];
const noWait = null;
const defaultSessionAnswers: Record<string, Schema.Json> = {
  "slot-start": { ci: false },
  "slot-inputs": {
    ci: false,
    followsRole: false,
    drain: { kind: "drain", reason: "Mobius restarts for an upgrade." },
    draining: noWait,
    startOff: noWait,
    paused: noWait,
    noAccess: noWait,
    queue: [],
    maxes: { implementer: 5, reviewer: 5 },
    slots: null,
  },
  "slot-taken": { inQueue: true, harness: "claude-code", model: "opus", effort: "" },
  "open-inputs": { ghMark: "", servers: [] },
};

const defaultToolsList = (): ReadonlyArray<typeof GoTool.Type> => [];
const defaultToolsCall = (request: typeof ToolsCallRequest.Type): typeof GoToolResult.Type => ({
  content: `unknown tool ${request.name}`,
  isError: true,
});
const defaultGhToken = ():
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly error: string } => ({ ok: true, token: "ghs_test" });

// The internal API of the Go host on the Unix socket: it keeps the calls that the Bun server sends.
export const makeFakeGo = Effect.fn("FakeGo.make")(function* (socket: string) {
  const calls: {
    readonly records: Array<typeof ChatRecord.Type>;
    readonly publishes: Array<typeof Publish.Type>;
    readonly toolLists: Array<typeof ToolsListRequest.Type>;
    readonly toolCalls: Array<typeof ToolsCallRequest.Type>;
    readonly ghTokens: Array<typeof GhTokenRequest.Type>;
    readonly backgrounds: Array<{ readonly session: string; readonly running: boolean }>;
    readonly sessionCalls: Array<{
      readonly session: string;
      readonly route: string;
      readonly body: Schema.Json;
    }>;
  } = {
    records: [],
    publishes: [],
    toolLists: [],
    toolCalls: [],
    ghTokens: [],
    backgrounds: [],
    sessionCalls: [],
  };
  const sessionAnswers = new Map<string, Schema.Json>(Object.entries(defaultSessionAnswers));

  let agentsMemory: typeof AgentsMemory.Type = { maxes: {}, writing: [], kept: [] };
  let toolsListHandler: (
    request: typeof ToolsListRequest.Type,
  ) => ReadonlyArray<typeof GoTool.Type> = defaultToolsList;
  let toolsCallHandler: (request: typeof ToolsCallRequest.Type) => typeof GoToolResult.Type =
    defaultToolsCall;
  let ghTokenHandler: (
    request: typeof GhTokenRequest.Type,
  ) =>
    { readonly ok: true; readonly token: string } | { readonly ok: false; readonly error: string } =
    defaultGhToken;

  const server = yield* BunHttpServer.make({ unix: socket });

  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const route = `${request.method} ${request.url}`;
      if (
        request.method === "POST" &&
        request.url.startsWith("/internal/sessions/") &&
        request.url.endsWith("/background")
      ) {
        const session = decodeURIComponent(
          request.url.slice("/internal/sessions/".length, -"/background".length),
        );
        const body = yield* Schema.decodeEffect(Schema.fromJsonString(BackgroundRequest))(
          yield* request.text,
        );
        calls.backgrounds.push({ session, running: body.running });
        return HttpServerResponse.empty({ status: 204 });
      }
      if (request.method === "POST" && request.url.startsWith("/internal/sessions/")) {
        const [session, name] = request.url.slice("/internal/sessions/".length).split("/");
        if (session !== undefined && name !== undefined && SessionRoutes.includes(name)) {
          const body = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(
            yield* request.text,
          );
          calls.sessionCalls.push({ session, route: name, body });
          const answer = sessionAnswers.get(name);
          return answer === undefined
            ? HttpServerResponse.empty({ status: 204 })
            : yield* HttpServerResponse.json(answer);
        }
      }
      switch (route) {
        case "POST /internal/drain/changed":
          return HttpServerResponse.empty({ status: 204 });
        case "POST /internal/publish":
          calls.publishes.push(
            yield* Schema.decodeEffect(Schema.fromJsonString(Publish))(yield* request.text),
          );
          return HttpServerResponse.empty({ status: 204 });
        case "POST /internal/records":
          calls.records.push(
            yield* Schema.decodeEffect(Schema.fromJsonString(ChatRecord))(yield* request.text),
          );
          return HttpServerResponse.empty({ status: 204 });
        case "POST /internal/agents/memory":
          return yield* HttpServerResponse.json(agentsMemory);
        case "POST /internal/tools/list": {
          const body = yield* Schema.decodeEffect(Schema.fromJsonString(ToolsListRequest))(
            yield* request.text,
          );
          calls.toolLists.push(body);
          return yield* HttpServerResponse.json({ tools: toolsListHandler(body) });
        }
        case "POST /internal/tools/call": {
          const body = yield* Schema.decodeEffect(Schema.fromJsonString(ToolsCallRequest))(
            yield* request.text,
          );
          calls.toolCalls.push(body);
          return yield* HttpServerResponse.json(toolsCallHandler(body));
        }
        case "POST /internal/gh-token": {
          const body = yield* Schema.decodeEffect(Schema.fromJsonString(GhTokenRequest))(
            yield* request.text,
          );
          calls.ghTokens.push(body);
          const result = ghTokenHandler(body);
          return result.ok
            ? yield* HttpServerResponse.json({ token: result.token })
            : yield* HttpServerResponse.json({ error: result.error }, { status: 500 });
        }
        default:
          return HttpServerResponse.empty({ status: 404 });
      }
    }).pipe(Effect.orDie),
  );

  return {
    calls,
    setSessionAnswer(route: string, answer: Schema.Json) {
      sessionAnswers.set(route, answer);
    },
    setAgentsMemory(memory: typeof AgentsMemory.Type) {
      agentsMemory = memory;
    },
    setToolsListHandler(handler: typeof toolsListHandler) {
      toolsListHandler = handler;
    },
    setToolsCallHandler(handler: typeof toolsCallHandler) {
      toolsCallHandler = handler;
    },
    setGhTokenHandler(handler: typeof ghTokenHandler) {
      ghTokenHandler = handler;
    },
  };
});
