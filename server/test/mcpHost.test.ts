import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { HttpClientRequest } from "effect/http";
import { SqlClient, SqlSchema } from "effect/sql";
import type { GoTool } from "../src/GoSocket.ts";
import { TestServer, testServer } from "./testServer.ts";

const KeyBody = Schema.Struct({ key: Schema.String });
const ListedBody = Schema.Struct({ version: Schema.String });

const JsonObject = Schema.Record(Schema.String, Schema.Json);

const ListToolsEnvelope = Schema.Struct({
  result: Schema.Struct({
    ttlMs: Schema.optional(Schema.Number),
    cacheScope: Schema.optional(Schema.String),
    tools: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        description: Schema.optional(Schema.String),
        inputSchema: JsonObject,
        _meta: Schema.optional(JsonObject),
      }),
    ),
  }),
});

const CallToolEnvelope = Schema.Struct({
  result: Schema.Struct({
    content: Schema.Array(
      Schema.Struct({
        type: Schema.String,
        text: Schema.String,
      }),
    ),
    isError: Schema.optional(Schema.Boolean),
  }),
});

const TranscriptRow = Schema.Struct({
  id: Schema.Int,
  session: Schema.Int,
  time: Schema.String,
  kind: Schema.String,
  json: Schema.String,
});

const echoTool: typeof GoTool.Type = {
  name: "echo",
  description: "Give the text.",
  inputSchema: {
    type: "object",
    properties: {
      text: { type: "string" },
      fail: { type: "boolean" },
    },
    required: ["fail", "text"],
    additionalProperties: false,
  },
};

const optionalEchoTool: typeof GoTool.Type = {
  name: "echo",
  description: "Give the text.",
  inputSchema: {
    type: "object",
    properties: {
      text: { type: "string" },
      fail: { type: "boolean" },
    },
    required: ["text"],
    additionalProperties: false,
  },
};

const noneTool: typeof GoTool.Type = {
  name: "none",
  description: "Take no arguments.",
  inputSchema: {
    type: "object",
    properties: {},
    required: [],
    additionalProperties: false,
  },
};

const Seeded = Layer.effect(
  TestServer,
  Effect.gen(function* () {
    const server = yield* testServer;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO sessions (id, role, harness, model, repository, workstream, started_at) VALUES (1, 'implementer', 'claude', 'opus', 'owner/shop', 12, '2026-10-05T00:00:00Z')`;
      yield* sql`INSERT INTO sessions (id, role, harness, model, repository, workstream, started_at) VALUES (2, 'lead', 'claude', 'opus', 'owner/shop', 12, '2026-10-05T00:00:00Z')`;
    }).pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));
    return server;
  }),
).pipe(Layer.provide(BunServices.layer));

const openKey = Effect.fn("openKey")(function* (caller: {
  readonly session: string;
  readonly role: string;
  readonly hasGhToken: boolean;
}) {
  const server = yield* TestServer;
  const response = yield* server.client.execute(
    HttpClientRequest.post("/internal/mcp/keys").pipe(HttpClientRequest.bodyJsonUnsafe(caller)),
  );
  assert.strictEqual(response.status, 200);
  const { key } = yield* Schema.decodeUnknownEffect(KeyBody)(yield* response.json);
  return key;
});

const closeKey = Effect.fn("closeKey")(function* (key: string) {
  const server = yield* TestServer;
  yield* server.client.del(`/internal/mcp/keys/${key}`);
});

const sendMcpJson = Effect.fn("sendMcpJson")(function* (
  key: string,
  version: string,
  body: { readonly method?: string; readonly params?: Schema.JsonObject } & Record<
    string,
    Schema.Json
  >,
  sessionId?: string,
) {
  const server = yield* TestServer;
  let request = HttpClientRequest.post(`/mcp/${key}`).pipe(
    HttpClientRequest.setHeader("Accept", "application/json, text/event-stream"),
    HttpClientRequest.setHeader("Mcp-Protocol-Version", version),
  );
  if (version === "2026-07-28" && body.method !== undefined) {
    request = HttpClientRequest.setHeader(request, "mcp-method", body.method);
    if (
      body.method === "tools/call" &&
      body.params !== undefined &&
      typeof body.params.name === "string"
    ) {
      request = HttpClientRequest.setHeader(request, "mcp-name", body.params.name);
    }
  }
  if (sessionId !== undefined) {
    request = HttpClientRequest.setHeader(request, "mcp-session-id", sessionId);
  }
  return yield* server.client.execute(HttpClientRequest.bodyJsonUnsafe(body)(request));
});

const decodeMcpBody = Effect.fn("decodeMcpBody")(function* <A, RD, RE>(
  schema: Schema.Decoder<A, RD>,
  response: { readonly text: Effect.Effect<string, RE> },
) {
  const text = yield* response.text;
  const dataLine = text
    .split("\n")
    .find((line) => line.startsWith("data: "))
    ?.slice("data: ".length);
  const jsonText = dataLine ?? text;
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(jsonText);
});

const v2026Meta: Schema.JsonObject = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};

const initializeMcp = Effect.fn("initializeMcp")(function* (key: string) {
  const initResponse = yield* sendMcpJson(key, "2026-07-28", {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2026-07-28",
      capabilities: {},
      clientInfo: { name: "test", version: "0.1.0" },
    },
  });
  assert.strictEqual(initResponse.status, 200);
  return initResponse.headers["mcp-session-id"];
});

const listMcpTools = Effect.fn("listMcpTools")(function* (key: string) {
  const sessionId = yield* initializeMcp(key);
  const response = yield* sendMcpJson(
    key,
    "2026-07-28",
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: v2026Meta } },
    sessionId,
  );
  assert.strictEqual(response.status, 200);
  return (yield* decodeMcpBody(ListToolsEnvelope, response)).result;
});

const callMcpTool = Effect.fn("callMcpTool")(function* (
  key: string,
  name: string,
  args: Schema.JsonObject | undefined,
) {
  const sessionId = yield* initializeMcp(key);
  const response = yield* sendMcpJson(
    key,
    "2026-07-28",
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params:
        args === undefined
          ? { name, _meta: v2026Meta }
          : { name, arguments: args, _meta: v2026Meta },
    },
    sessionId,
  );
  assert.strictEqual(response.status, 200);
  return (yield* decodeMcpBody(CallToolEnvelope, response)).result;
});

layer(Seeded, { excludeTestServices: true })("the MCP host of the Bun server", (it) => {
  it.effect(
    "serves the sorted tool list of multiple open keys with cache hints and tells the listed protocol version",
    () =>
      Effect.gen(function* () {
        const server = yield* TestServer;
        server.fakeGo.setToolsListHandler(({ role }) =>
          role === "skill_review" ? [noneTool, echoTool] : [noneTool],
        );

        const first = yield* openKey({ session: "1", role: "skill_review", hasGhToken: false });
        const second = yield* openKey({ session: "2", role: "implementer", hasGhToken: false });

        const listResult = yield* listMcpTools(first);
        const listed = listResult.tools;
        assert.strictEqual(listResult.ttlMs, 0);
        assert.strictEqual(listResult.cacheScope, "private");
        assert.deepStrictEqual(
          listed.map((tool) => tool.name),
          ["echo", "none"],
        );
        assert.strictEqual(listed[0]?.description, "Give the text.");
        assert.deepStrictEqual(listed[0]?.inputSchema, {
          type: "object",
          properties: {
            fail: { type: "boolean" },
            text: { type: "string" },
          },
          required: ["fail", "text"],
          additionalProperties: false,
        });
        assert.deepStrictEqual(listed[1]?.inputSchema, {
          type: "object",
          properties: {},
          required: [],
          additionalProperties: false,
        });
        assert.deepStrictEqual(listed[0]?.["_meta"], { "anthropic/alwaysLoad": true });

        const versionResponse = yield* server.client.get(`/internal/mcp/keys/${first}/listed`);
        assert.strictEqual(versionResponse.status, 200);
        assert.deepStrictEqual(
          yield* Schema.decodeUnknownEffect(ListedBody)(yield* versionResponse.json),
          { version: "2026-07-28" },
        );

        const secondListed = (yield* listMcpTools(second)).tools;
        assert.deepStrictEqual(
          secondListed.map((tool) => tool.name),
          ["background_state", "none"],
        );

        yield* closeKey(first);
        yield* closeKey(second);
      }),
  );

  it.effect(
    "calls a Go tool, handles null arguments and optional fields, and writes the transcript row",
    () =>
      Effect.gen(function* () {
        const server = yield* TestServer;
        server.fakeGo.setToolsListHandler(() => [optionalEchoTool, noneTool]);
        server.fakeGo.setToolsCallHandler(({ name, arguments: args }) => {
          if (name === "none") {
            return { content: JSON.stringify(args), isError: false };
          }
          if (name === "echo") {
            const text = typeof args.text === "string" ? args.text : "";
            return args.fail === true
              ? { content: text, isError: true }
              : { content: text, isError: false };
          }
          return { content: `unknown ${name}`, isError: true };
        });

        const key = yield* openKey({ session: "1", role: "skill_review", hasGhToken: false });
        const publishesBefore = server.go.publishes.length;

        const ok = yield* callMcpTool(key, "echo", { text: "Hello." });
        assert.isFalse(ok.isError);
        assert.deepStrictEqual(ok.content, [{ type: "text", text: "Hello." }]);

        const failed = yield* callMcpTool(key, "echo", { text: "No such issue.", fail: true });
        assert.isTrue(failed.isError);
        assert.deepStrictEqual(failed.content, [{ type: "text", text: "No such issue." }]);

        const nullCall = yield* sendMcpJson(key, "2025-11-25", {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "none", arguments: null },
        });
        assert.strictEqual(nullCall.status, 200);
        const nullBody = yield* decodeMcpBody(CallToolEnvelope, nullCall);
        assert.isFalse(nullBody.result.isError);
        assert.deepStrictEqual(nullBody.result.content, [{ type: "text", text: "{}" }]);

        const rows = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* SqlSchema.findAll({
            Request: Schema.Void,
            Result: TranscriptRow,
            execute: () =>
              sql`SELECT * FROM transcript WHERE session = 1 AND kind = 'mcp_call' ORDER BY id`,
          })();
        }).pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));

        assert.strictEqual(rows.length, 3);
        assert.strictEqual(
          rows[0]?.json,
          '{"arguments":{"text":"Hello."},"result":"Hello.","tool":"echo"}',
        );
        assert.strictEqual(
          rows[1]?.json,
          '{"arguments":{"fail":true,"text":"No such issue."},"error":"No such issue.","tool":"echo"}',
        );
        assert.strictEqual(rows[2]?.json, '{"arguments":{},"result":"{}","tool":"none"}');
        assert.strictEqual(server.go.publishes.length - publishesBefore, 3);
        assert.deepStrictEqual(server.go.publishes.at(-1)?.transcriptRow, rows[2]);

        yield* closeKey(key);
      }),
  );

  it.effect("gives ttlMs and cacheScope on 2025-11-25 tools/list and records the version", () =>
    Effect.gen(function* () {
      const server = yield* TestServer;
      server.fakeGo.setToolsListHandler(() => [noneTool]);
      const key = yield* openKey({ session: "1", role: "skill_review", hasGhToken: false });

      const response = yield* sendMcpJson(key, "2025-11-25", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      });
      assert.strictEqual(response.status, 200);
      const body = yield* decodeMcpBody(ListToolsEnvelope, response);
      assert.strictEqual(body.result.ttlMs, 0);
      assert.strictEqual(body.result.cacheScope, "private");
      assert.deepStrictEqual(body.result.tools[0]?.["_meta"], { "anthropic/alwaysLoad": true });

      const listed = yield* server.client.get(`/internal/mcp/keys/${key}/listed`);
      assert.strictEqual(listed.status, 200);
      assert.deepStrictEqual(yield* Schema.decodeUnknownEffect(ListedBody)(yield* listed.json), {
        version: "2025-11-25",
      });

      yield* closeKey(key);
    }),
  );

  it.effect("serves background_state in Bun and syncs the state to go.sock", () =>
    Effect.gen(function* () {
      const server = yield* TestServer;
      server.fakeGo.setToolsListHandler(() => []);
      const key = yield* openKey({ session: "2", role: "implementer", hasGhToken: false });
      const bgBefore = server.go.backgrounds.length;

      const running = yield* callMcpTool(key, "background_state", { state: "running" });
      assert.isFalse(running.isError);
      assert.deepStrictEqual(running.content, [
        { type: "text", text: "Mobius has the state running." },
      ]);

      const done = yield* callMcpTool(key, "background_state", { state: "done" });
      assert.isFalse(done.isError);
      assert.deepStrictEqual(done.content, [{ type: "text", text: "Mobius has the state done." }]);

      const invalid = yield* sendMcpJson(key, "2025-11-25", {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "background_state", arguments: { state: "paused" } },
      });
      const invalidBody = yield* decodeMcpBody(CallToolEnvelope, invalid);
      assert.isTrue(invalidBody.result.isError);
      assert.deepStrictEqual(invalidBody.result.content, [
        { type: "text", text: "state must be running or done." },
      ]);

      assert.deepStrictEqual(server.go.backgrounds.slice(bgBefore), [
        { session: "2", running: true },
        { session: "2", running: false },
      ]);

      yield* closeKey(key);
    }),
  );

  it.effect("updates the caller of a kept key with setMcpCaller", () =>
    Effect.gen(function* () {
      const server = yield* TestServer;
      server.fakeGo.setToolsListHandler(() => [noneTool]);
      server.fakeGo.setToolsCallHandler(({ session, role }) => ({
        content: `${session}:${role}`,
        isError: false,
      }));
      server.fakeGo.setGhTokenHandler(({ session }) => ({ ok: true, token: `tok_${session}` }));

      const key = yield* openKey({ session: "1", role: "implementer", hasGhToken: false });
      const tokenBefore = yield* server.client.get(`/gh-token/${key}`);
      assert.strictEqual(tokenBefore.status, 404);

      const updated = yield* server.client.execute(
        HttpClientRequest.post(`/internal/mcp/keys/${key}/caller`).pipe(
          HttpClientRequest.bodyJsonUnsafe({ session: "2", role: "lead", hasGhToken: true }),
        ),
      );
      assert.strictEqual(updated.status, 200);

      const tokenAfter = yield* server.client.get(`/gh-token/${key}`);
      assert.strictEqual(tokenAfter.status, 200);
      assert.strictEqual(yield* tokenAfter.text, "tok_2");

      const callAfter = yield* callMcpTool(key, "none", {});
      assert.isFalse(callAfter.isError);
      assert.deepStrictEqual(callAfter.content, [{ type: "text", text: "2:lead" }]);

      yield* closeKey(key);
    }),
  );

  it.effect("answers gh-token according to hasGhToken and the Go error", () =>
    Effect.gen(function* () {
      const server = yield* TestServer;
      server.fakeGo.setToolsListHandler(() => []);
      server.fakeGo.setGhTokenHandler(({ session }) =>
        session === "1" ? { ok: true, token: "ghu_1" } : { ok: false, error: "authorize the App" },
      );

      const lead = yield* openKey({ session: "1", role: "lead", hasGhToken: true });
      const failing = yield* openKey({ session: "2", role: "lead", hasGhToken: true });
      const other = yield* openKey({ session: "2", role: "implementer", hasGhToken: false });

      const leadReply = yield* server.client.get(`/gh-token/${lead}`);
      assert.strictEqual(leadReply.status, 200);
      assert.strictEqual(yield* leadReply.text, "ghu_1");

      const failingReply = yield* server.client.get(`/gh-token/${failing}`);
      assert.strictEqual(failingReply.status, 500);
      assert.strictEqual(yield* failingReply.text, "authorize the App\n");

      const otherReply = yield* server.client.get(`/gh-token/${other}`);
      assert.strictEqual(otherReply.status, 404);
      assert.strictEqual(yield* otherReply.text, "404 page not found\n");

      yield* closeKey(lead);
      yield* closeKey(failing);
      yield* closeKey(other);
    }),
  );

  it.effect("answers 404 for an unknown or closed key", () =>
    Effect.gen(function* () {
      const server = yield* TestServer;
      server.fakeGo.setToolsListHandler(() => [noneTool]);
      const closed = yield* openKey({ session: "1", role: "lead", hasGhToken: true });
      yield* closeKey(closed);

      for (const key of ["unknown", closed]) {
        const mcpReply = yield* sendMcpJson(key, "2026-07-28", {});
        assert.strictEqual(mcpReply.status, 404, `mcp ${key}`);

        const tokenReply = yield* server.client.get(`/gh-token/${key}`);
        assert.strictEqual(tokenReply.status, 404, `gh-token ${key}`);

        const listedReply = yield* server.client.get(`/internal/mcp/keys/${key}/listed`);
        assert.strictEqual(listedReply.status, 404, `listed ${key}`);
      }
    }),
  );

  it.effect("opens and closes port keys on bun.sock", () =>
    Effect.gen(function* () {
      const server = yield* TestServer;
      const openResponse = yield* server.client.execute(
        HttpClientRequest.post("/internal/ports").pipe(HttpClientRequest.bodyJsonUnsafe({})),
      );
      assert.strictEqual(openResponse.status, 200);
      const { key } = yield* Schema.decodeUnknownEffect(KeyBody)(yield* openResponse.json);

      const reserveResponse = yield* server.client.post(`/ports/${key}?count=2`);
      assert.strictEqual(reserveResponse.status, 200);
      const lines = (yield* reserveResponse.text)
        .trimEnd()
        .split("\n")
        .filter((line) => line !== "");
      assert.strictEqual(lines.length, 2);

      const closeResponse = yield* server.client.del(`/internal/ports/${key}`);
      assert.strictEqual(closeResponse.status, 200);

      const afterClose = yield* server.client.post(`/ports/${key}?count=1`);
      assert.strictEqual(afterClose.status, 404);
    }),
  );

  it.effect(
    "makes a new port key on POST /internal/ports and keeps existing MCP sessions open",
    () =>
      Effect.gen(function* () {
        const server = yield* TestServer;
        server.fakeGo.setToolsListHandler(() => [noneTool]);
        const sessionKey = yield* openKey({ session: "1", role: "lead", hasGhToken: false });

        const openResponse = yield* server.client.execute(
          HttpClientRequest.post("/internal/ports").pipe(
            HttpClientRequest.bodyJsonUnsafe({ key: sessionKey }),
          ),
        );
        assert.strictEqual(openResponse.status, 200);
        const { key: portKey } = yield* Schema.decodeUnknownEffect(KeyBody)(
          yield* openResponse.json,
        );
        assert.notStrictEqual(portKey, sessionKey);

        const listResult = yield* listMcpTools(sessionKey);
        assert.deepStrictEqual(
          listResult.tools.map((tool) => tool.name),
          ["none"],
        );

        yield* server.client.del(`/internal/ports/${portKey}`);
        yield* closeKey(sessionKey);
      }),
  );
});
