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
const HangRowRequest = Schema.Struct({ note: Schema.optional(Schema.String), text: Schema.String });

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
    readonly hangRows: Array<{
      readonly session: string;
      readonly kind: "note" | "check";
      readonly note: string | undefined;
      readonly text: string;
    }>;
  } = {
    records: [],
    publishes: [],
    toolLists: [],
    toolCalls: [],
    ghTokens: [],
    backgrounds: [],
    hangRows: [],
  };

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
      const hangRow = /^\/internal\/sessions\/([^/]+)\/(note|check)$/.exec(request.url);
      if (request.method === "POST" && hangRow !== null) {
        const body = yield* Schema.decodeEffect(Schema.fromJsonString(HangRowRequest))(
          yield* request.text,
        );
        calls.hangRows.push({
          session: decodeURIComponent(hangRow[1] ?? ""),
          kind: hangRow[2] === "check" ? "check" : "note",
          note: body.note,
          text: body.text,
        });
        return HttpServerResponse.empty({ status: 204 });
      }
      switch (route) {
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
