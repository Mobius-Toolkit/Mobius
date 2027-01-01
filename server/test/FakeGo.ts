import { mkdirSync } from "node:fs";
import { BunHttpServer } from "@effect/platform-bun";
import { DateTime, Effect, Path, Schema } from "effect";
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
const StoredBinding = Schema.Struct({
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  context: Schema.Int,
  max: Schema.Int,
});
const IssueSettingRequest = Schema.Struct({
  role: Schema.String,
  repository: Schema.String,
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
  issue: Schema.Int,
  harness: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  effort: Schema.optional(Schema.String),
  current: Schema.optional(StoredBinding),
  next: Schema.optional(StoredBinding),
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
const OwnerMessageRequest = Schema.Struct({
  id: Schema.Int,
  text: Schema.String,
  images: Schema.Array(Schema.Struct({ mimeType: Schema.String, data: Schema.String })),
  inboxItems: Schema.Array(Schema.Struct({ reference: Schema.String, link: Schema.String })),
  selections: Schema.Array(Schema.Struct({ source: Schema.String, text: Schema.String })),
  voice: Schema.Boolean,
  voiceSeconds: Schema.Int,
});
const DoneOwnerActionRequest = Schema.Struct({ id: Schema.Int, note: Schema.String });
const ItemRequest = Schema.Struct({ id: Schema.Int });
const RepositoryRequest = Schema.Struct({ repository: Schema.String });

const SessionRoutes = [
  "slot-start",
  "slot-inputs",
  "slot-wait",
  "slot-taken",
  "node",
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
    maxes: { implementer: 5, reviewer: 5, researcher: 5, triager: 5, operator: 5 },
    slots: null,
  },
  "slot-taken": { inQueue: true, harness: "claude-code", model: "opus", effort: "" },
  "open-inputs": { ghMark: "" },
};

const triagerSettings = (dataDir: string) => ({
  dataDir,
  agentsAddr: "127.0.0.1:1",
  toolsTimeout: 200,
  startTimeout: 30_000,
  maxRestarts: 0,
  limits: {
    hangTimeout: 900_000,
    backgroundTimeout: 3_600_000,
    absorbTimeout: 30_000,
    startTimeout: 30_000,
    maxRetries: 3,
  },
  texts: { retry: "Retry.", hangFor: "15m0s", backgroundFor: "1h0m0s", absorbFor: "30s" },
  detailsPrefix: "New details.\n\n",
  wait: { prompt: "Wait.", interval: 300_000, timeout: 3_600_000, note: "Wait ended." },
});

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
  const path = yield* Path.Path;
  const calls: {
    readonly records: Array<typeof ChatRecord.Type>;
    readonly publishes: Array<typeof Publish.Type>;
    readonly toolLists: Array<typeof ToolsListRequest.Type>;
    readonly toolCalls: Array<typeof ToolsCallRequest.Type>;
    readonly ghTokens: Array<typeof GhTokenRequest.Type>;
    readonly issueBindings: Array<typeof IssueSettingRequest.Type>;
    readonly roleChecks: Array<typeof RolesCheckRequest.Type>;
    readonly pollWakes: { count: number };
    readonly ownerMessages: Array<{
      readonly route: string;
      readonly body: typeof OwnerMessageRequest.Type;
    }>;
    readonly doneOwnerActions: Array<typeof DoneOwnerActionRequest.Type>;
    readonly researchers: Array<{ readonly route: string; readonly body: Schema.Json }>;
    readonly triagers: Array<{ readonly route: string; readonly body: Schema.Json }>;
    readonly operators: Array<{ readonly route: string; readonly body: Schema.Json }>;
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
    pollWakes: { count: 0 },
    ownerMessages: [],
    doneOwnerActions: [],
    researchers: [],
    triagers: [],
    operators: [],
    sessionCalls: [],
  };
  const mergeQueues = new Map<number, { place: number | null; size: number }>();
  let doneOwnerActionRefusal = "";
  let issueBindingRefusal = "";
  let roleCheckRefusal = "";
  let roleCheckGate: Effect.Effect<void> = Effect.void;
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
      if (request.method === "POST" && request.url.startsWith("/internal/researchers/")) {
        const name = request.url.slice("/internal/researchers/".length);
        const body = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(
          yield* request.text,
        );
        calls.researchers.push({ route: name, body });
        if (name === "prepare") {
          const { dir } = yield* Schema.decodeUnknownEffect(Schema.Struct({ dir: Schema.String }))(
            body,
          );
          mkdirSync(dir, { recursive: true });
        }
        return name === "prepare"
          ? yield* HttpServerResponse.json({ prompt: "Where is the price?", images: [] })
          : HttpServerResponse.empty({ status: 204 });
      }
      if (request.method === "POST" && request.url.startsWith("/internal/triagers/")) {
        const name = request.url.slice("/internal/triagers/".length);
        const body = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(
          yield* request.text,
        );
        calls.triagers.push({ route: name, body });
        if (name === "register") {
          const { session } = yield* Schema.decodeUnknownEffect(
            Schema.Struct({ session: Schema.Int }),
          )(body);
          const dataDir = path.dirname(socket);
          const dir = path.join(dataDir, "scratch", String(session));
          mkdirSync(dir, { recursive: true });
          return yield* HttpServerResponse.json({ dir, settings: triagerSettings(dataDir) });
        }
        return name === "prepare"
          ? yield* HttpServerResponse.json({ over: false, prompt: "Read the issue." })
          : HttpServerResponse.empty({ status: 204 });
      }
      if (request.method === "POST" && request.url.startsWith("/internal/operators/")) {
        const name = request.url.slice("/internal/operators/".length);
        const body = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(
          yield* request.text,
        );
        calls.operators.push({ route: name, body });
        if (name === "register") {
          const { spec } = yield* Schema.decodeUnknownEffect(
            Schema.Struct({ spec: Schema.Struct({ dir: Schema.String }) }),
          )(body);
          mkdirSync(spec.dir, { recursive: true });
        }
        return name === "prepare"
          ? yield* HttpServerResponse.json({ prompt: "Do the work.", images: [] })
          : HttpServerResponse.empty({ status: 204 });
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
        case "POST /internal/inbox/merge-queue-place": {
          const body = yield* Schema.decodeEffect(Schema.fromJsonString(ItemRequest))(
            yield* request.text,
          );
          return yield* HttpServerResponse.json(
            mergeQueues.get(body.id) ?? { place: null, size: 0 },
          );
        }
        case "POST /internal/inbox/post-owner-message":
        case "POST /internal/inbox/add-display-only-owner-message": {
          calls.ownerMessages.push({
            route: request.url,
            body: yield* Schema.decodeEffect(Schema.fromJsonString(OwnerMessageRequest))(
              yield* request.text,
            ),
          });
          return HttpServerResponse.empty({ status: 204 });
        }
        case "POST /internal/inbox/done-owner-action": {
          const body = yield* Schema.decodeEffect(Schema.fromJsonString(DoneOwnerActionRequest))(
            yield* request.text,
          );
          calls.doneOwnerActions.push(body);
          return yield* HttpServerResponse.json({
            refused: doneOwnerActionRefusal,
            action: "Check it",
            next: "review",
          });
        }
        case "POST /internal/inbox/send-again":
          return yield* HttpServerResponse.json({ outcome: "sent" });
        case "POST /internal/inbox/action":
          return yield* HttpServerResponse.json({ action: null });
        case "POST /internal/clock":
          return yield* HttpServerResponse.json({ now: DateTime.formatIso(yield* DateTime.now) });
        case "POST /internal/poll/wake":
          calls.pollWakes.count += 1;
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
    setMergeQueue(item: number, queue: { place: number | null; size: number }) {
      mergeQueues.set(item, queue);
    },
    setDoneOwnerActionRefusal(refusal: string) {
      doneOwnerActionRefusal = refusal;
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
    setGhTokenHandler(handler: typeof ghTokenHandler) {
      ghTokenHandler = handler;
    },
  };
});
