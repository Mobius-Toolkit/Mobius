import { BunHttpServer } from "@effect/platform-bun";
import { DateTime, Effect, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { AgentsMemory, ChatRecord, GoTool, GoToolResult } from "../src/GoSocket.ts";
import { Row } from "../src/transcript/Line.ts";

const Publish = Schema.Struct({
  workstreams: Schema.Boolean,
  pauses: Schema.optional(Schema.Boolean),
  switches: Schema.optional(Schema.Boolean),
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
const IssueSettingRequest = Schema.Struct({
  role: Schema.String,
  repository: Schema.String,
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
  issue: Schema.Int,
  harness: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  effort: Schema.optional(Schema.String),
});
const RoleBinding = Schema.Struct({
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  context: Schema.Int,
  max: Schema.Int,
});
const RolesCheckRequest = Schema.Struct({
  roles: Schema.Array(Schema.Struct({ role: Schema.String, ...RoleBinding.fields })),
  changed: Schema.Array(Schema.String),
});
const RepositoryRequest = Schema.Struct({ repository: Schema.String });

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
    readonly issueBindings: Array<typeof IssueSettingRequest.Type>;
    readonly roleChecks: Array<typeof RolesCheckRequest.Type>;
    readonly accessSyncs: { count: number };
    readonly pollWakes: { count: number };
    readonly roleApplied: { count: number };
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
    issueBindings: [],
    roleChecks: [],
    accessSyncs: { count: 0 },
    pollWakes: { count: 0 },
    roleApplied: { count: 0 },
    sessionCalls: [],
  };
  let issueBindingRefusal = "";
  let roleCheckRefusal = "";
  let roleCheckGate: Effect.Effect<void> = Effect.void;
  let accessKeys: ReadonlyArray<{
    readonly harness: string;
    readonly model: string;
    readonly effort: string;
  }> = [];
  let sessionBinding = { harness: "claude-code", model: "opus", effort: "high", level: "role" };
  const knownRepositories = new Set(["owner/shop"]);
  const sessionAnswers = new Map<string, Schema.Json>(Object.entries(defaultSessionAnswers));

  let agentsMemory: typeof AgentsMemory.Type = { maxes: {}, writing: [] };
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
        case "POST /internal/issue-bindings/binding": {
          calls.issueBindings.push(
            yield* Schema.decodeEffect(Schema.fromJsonString(IssueSettingRequest))(
              yield* request.text,
            ),
          );
          return yield* HttpServerResponse.json(sessionBinding);
        }
        case "POST /internal/issue-bindings/store": {
          calls.issueBindings.push(
            yield* Schema.decodeEffect(Schema.fromJsonString(IssueSettingRequest))(
              yield* request.text,
            ),
          );
          return yield* HttpServerResponse.json({ refused: issueBindingRefusal });
        }
        case "POST /internal/roles/check": {
          calls.roleChecks.push(
            yield* Schema.decodeEffect(Schema.fromJsonString(RolesCheckRequest))(
              yield* request.text,
            ),
          );
          yield* roleCheckGate;
          return yield* HttpServerResponse.json({ refused: roleCheckRefusal });
        }
        case "POST /internal/access/keys":
          return yield* HttpServerResponse.json({
            keys: accessKeys,
            now: DateTime.formatIso(yield* DateTime.now),
          });
        case "POST /internal/access/sync":
          calls.accessSyncs.count += 1;
          return HttpServerResponse.empty({ status: 204 });
        case "POST /internal/poll/wake":
          calls.pollWakes.count += 1;
          return HttpServerResponse.empty({ status: 204 });
        case "POST /internal/roles/applied":
          calls.roleApplied.count += 1;
          return HttpServerResponse.empty({ status: 204 });
        case "POST /internal/repositories/known": {
          const body = yield* Schema.decodeEffect(Schema.fromJsonString(RepositoryRequest))(
            yield* request.text,
          );
          return yield* HttpServerResponse.json({ known: knownRepositories.has(body.repository) });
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
    setIssueBindingRefusal(refusal: string) {
      issueBindingRefusal = refusal;
    },
    setRoleCheckRefusal(refusal: string) {
      roleCheckRefusal = refusal;
    },
    // gate holds each check of config.toml for a Role change until it completes.
    setRoleCheckGate(gate: Effect.Effect<void>) {
      roleCheckGate = gate;
    },
    setAccessKeys(keys: typeof accessKeys) {
      accessKeys = keys;
    },
    setSessionBinding(binding: typeof sessionBinding) {
      sessionBinding = binding;
    },
    setGhTokenHandler(handler: typeof ghTokenHandler) {
      ghTokenHandler = handler;
    },
  };
});
