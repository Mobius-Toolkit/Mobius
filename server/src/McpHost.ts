import {
  Context,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Layer,
  Option,
  Predicate,
  Schema,
  Scope,
  Semaphore,
} from "effect";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import { HttpRouter, HttpServerError, HttpServerRequest, HttpServerResponse } from "effect/http";
import { SqlClient, SqlSchema } from "effect/sql";
import { GoSocket, type GoTool } from "./GoSocket.ts";
import { McpHostFailed, McpKeyNotFound, type McpCaller } from "./api/McpHost.ts";
import { compact, Row } from "./transcript/Line.ts";

// The range is below the ephemeral ports of Linux (32768 and up) and of macOS (49152 and up), so the kernel gives none
// of them to an outgoing connection.
const firstPort = 20000;
const lastPort = 32767;

const base32Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

const backgroundRoles = new Set([
  "operator",
  "researcher",
  "judge",
  "diagnoser",
  "curator",
  "triager",
  "reviewer",
  "implementer",
  "lead_chat",
  "coordinator",
]);

const backgroundStateDescription =
  "Tell Mobius if a background task of this session still runs. Call it with running before you end a turn while a task still runs, and call it when Mobius asks. Mobius continues to wait while you give the state running.";

const JsonObject = Schema.Record(Schema.String, Schema.Json);
const isJsonObject: (value: Schema.Json | undefined) => value is Schema.JsonObject =
  Schema.is(JsonObject);
const decodeJsonObject = Schema.decodeUnknownEffect(JsonObject);
const decodeJsonStringOption = Schema.decodeUnknownOption(Schema.fromJsonString(JsonObject));
const decodeToolJson = Schema.decodeUnknownEffect(McpSchema.ToolJson);

type Caller = typeof McpCaller.Type;

type KeyHttpEffect = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  HttpServerError.HttpServerError,
  Scope.Scope | HttpServerRequest.HttpServerRequest
>;

interface Entry {
  readonly portsOnly: boolean;
  caller: Caller;
  readonly listed: Deferred.Deferred<string, McpKeyNotFound>;
  negotiatedProtocol: string | undefined;
  readonly ports: Set<number>;
  readonly scope: Scope.Closeable | undefined;
  readonly httpEffect: KeyHttpEffect | undefined;
}

const randomKey = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let output = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += base32Alphabet.charAt((buffer >>> bits) & 31);
    }
  }
  if (bits > 0) {
    output += base32Alphabet.charAt((buffer << (5 - bits)) & 31);
  }
  return output;
};

const notFoundResponse = () =>
  HttpServerResponse.text("404 page not found\n", {
    status: 404,
    contentType: "text/plain; charset=utf-8",
  });

const tryReservePort = (port: number): boolean => {
  try {
    const listener = Bun.listen({
      hostname: "127.0.0.1",
      port,
      socket: {
        data() {},
      },
    });
    listener.stop(true);
    return true;
  } catch {
    return false;
  }
};

const sessionRowId = (session: string): number | undefined => {
  if (!/^\d+$/.test(session)) {
    return undefined;
  }
  const value = Number(session);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
};

const rewriteToolArgs = (
  rpc: Schema.JsonObject,
  method: string | undefined,
  protocolHeader: string | undefined,
  hasSessionHeader: boolean,
): {
  readonly body: Schema.JsonObject;
  readonly mutated: boolean;
  readonly headers: Record<string, string>;
} => {
  let body = rpc;
  let mutated = false;
  const extraHeaders: Record<string, string> = {};

  if (method === "tools/call" && isJsonObject(body.params) && body.params.arguments === null) {
    body = { ...body, params: { ...body.params, arguments: {} } };
    mutated = true;
  }

  if (
    protocolHeader === "2025-11-25" &&
    !hasSessionHeader &&
    method !== undefined &&
    method !== "initialize"
  ) {
    extraHeaders["mcp-protocol-version"] = "2026-07-28";
    extraHeaders["mcp-method"] = method;
    if (
      method === "tools/call" &&
      isJsonObject(body.params) &&
      Predicate.isString(body.params.name)
    ) {
      extraHeaders["mcp-name"] = body.params.name;
    }
    const params = isJsonObject(body.params) ? body.params : {};
    const meta = isJsonObject(params["_meta"]) ? params["_meta"] : {};
    body = {
      ...body,
      params: {
        ...params,
        _meta: {
          ...meta,
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    };
    mutated = true;
  }

  return { body, mutated, headers: extraHeaders };
};

export class McpHost extends Context.Service<
  McpHost,
  {
    readonly openPorts: (requestedKey?: string) => Effect.Effect<string>;
    readonly closeKey: (key: string) => Effect.Effect<void>;
    readonly openKey: (caller: Caller) => Effect.Effect<string, McpHostFailed>;
    readonly setCaller: (key: string, caller: Caller) => Effect.Effect<void>;
    readonly waitListed: (key: string) => Effect.Effect<string, McpKeyNotFound>;
    readonly handleMcp: (
      key: string,
    ) => Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      never,
      Scope.Scope | HttpServerRequest.HttpServerRequest
    >;
    readonly handleGhToken: (
      key: string,
    ) => Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      never,
      HttpServerRequest.HttpServerRequest
    >;
    readonly handlePorts: (
      key: string,
    ) => Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      never,
      HttpServerRequest.HttpServerRequest
    >;
    readonly backgroundRunning: (session: string) => Effect.Effect<boolean | undefined>;
  }
>()("mobius/server/McpHost") {
  static readonly layer = Layer.effect(
    McpHost,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const goSocket = yield* GoSocket;
      const entries = new Map<string, Entry>();
      const backgroundSessions = new Map<string, boolean>();
      const portSemaphore = Semaphore.makeUnsafe(1);

      const insertTranscriptRow = SqlSchema.findOne({
        Request: Schema.Struct({
          session: Schema.Int,
          time: Schema.String,
          kind: Schema.Literal("mcp_call"),
          json: Schema.String,
        }),
        Result: Row,
        execute: (params) =>
          sql`INSERT INTO transcript (session, time, kind, json) VALUES (${params.session}, ${params.time}, ${params.kind}, ${params.json}) RETURNING *`,
      });

      const backgroundStateSchema = yield* decodeToolJson({
        type: "object",
        properties: {
          state: {
            type: "string",
            enum: ["running", "done"],
            description: "running: a background task still runs. done: each background task ended.",
          },
        },
        required: ["state"],
        additionalProperties: false,
      }).pipe(Effect.orDie);

      const closeEntry = Effect.fn("McpHost.closeEntry")(function* (key: string, entry: Entry) {
        entries.delete(key);
        const session = entry.caller.session;
        if (session !== "") {
          let referenced = false;
          for (const other of entries.values()) {
            if (!other.portsOnly && other.caller.session === session) {
              referenced = true;
              break;
            }
          }
          if (!referenced) {
            backgroundSessions.delete(session);
          }
        }
        yield* Deferred.fail(
          entry.listed,
          new McpKeyNotFound({ error: "The MCP key closed before tools/list." }),
        ).pipe(Effect.ignore);
        if (entry.scope !== undefined) {
          yield* Scope.close(entry.scope, Exit.void).pipe(Effect.ignore);
        }
      });

      yield* Effect.addFinalizer(() =>
        Effect.forEach(Array.from(entries.entries()), ([key, entry]) => closeEntry(key, entry), {
          discard: true,
        }),
      );

      const recordCall = Effect.fn("McpHost.recordCall")(function* (
        session: string,
        toolName: string,
        args: Schema.JsonObject,
        content: string,
        isError: boolean,
      ) {
        const sessionId = sessionRowId(session);
        if (sessionId === undefined) {
          return;
        }
        const payload: Schema.JsonObject = isError
          ? { tool: toolName, arguments: args, error: content }
          : { tool: toolName, arguments: args, result: content };
        const json = compact(payload);
        const now = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
        const inserted = yield* insertTranscriptRow({
          session: sessionId,
          time: now,
          kind: "mcp_call",
          json,
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Add the mcp_call Transcript row failed").pipe(
              Effect.annotateLogs({ session, tool: toolName, cause: String(cause) }),
              Effect.as<typeof Row.Type | undefined>(undefined),
            ),
          ),
        );
        if (inserted !== undefined) {
          yield* goSocket.publishTranscriptRow(inserted);
        }
      });

      const handleBackgroundState = Effect.fn("McpHost.handleBackgroundState")(function* (
        caller: Caller,
        args: Schema.JsonObject,
      ) {
        const keys = Object.keys(args);
        if (keys.some((name) => name !== "state") || !Predicate.isString(args.state)) {
          const content = "Invalid arguments for background_state.";
          yield* recordCall(caller.session, "background_state", args, content, true);
          return new McpSchema.CallToolResult({
            content: [{ type: "text", text: content }],
            isError: true,
          });
        }
        if (args.state !== "running" && args.state !== "done") {
          const content = "state must be running or done.";
          yield* recordCall(caller.session, "background_state", args, content, true);
          return new McpSchema.CallToolResult({
            content: [{ type: "text", text: content }],
            isError: true,
          });
        }
        const running = args.state === "running";
        if (caller.session !== "") {
          const syncError = yield* goSocket
            .setBackground({ session: caller.session, running })
            .pipe(
              Effect.as<string | undefined>(undefined),
              Effect.catchTag("GoSocketError", (error) => Effect.succeed(error.message)),
            );
          if (syncError !== undefined) {
            yield* recordCall(caller.session, "background_state", args, syncError, true);
            return new McpSchema.CallToolResult({
              content: [{ type: "text", text: syncError }],
              isError: true,
            });
          }
          backgroundSessions.set(caller.session, running);
        }
        const content = `Mobius has the state ${args.state}.`;
        yield* recordCall(caller.session, "background_state", args, content, false);
        return new McpSchema.CallToolResult({
          content: [{ type: "text", text: content }],
          isError: false,
        });
      });

      const handleGoTool = Effect.fn("McpHost.handleGoTool")(function* (
        caller: Caller,
        toolName: string,
        args: Schema.JsonObject,
      ) {
        const result = yield* goSocket
          .toolsCall({
            session: caller.session,
            role: caller.role,
            name: toolName,
            arguments: args,
          })
          .pipe(
            Effect.catchTag("GoSocketError", (error) =>
              Effect.succeed({ content: error.message, isError: true }),
            ),
          );
        yield* recordCall(caller.session, toolName, args, result.content, result.isError);
        return new McpSchema.CallToolResult({
          content: [{ type: "text", text: result.content }],
          isError: result.isError,
        });
      });

      const buildMcpHttpEffect = Effect.fn("McpHost.buildMcpHttpEffect")(function* (
        key: string,
        tools: ReadonlyArray<typeof GoTool.Type>,
        includeBackgroundState: boolean,
        keyScope: Scope.Closeable,
      ) {
        const allTools: Array<{
          readonly kind: "go" | "background_state";
          readonly tool: typeof GoTool.Type;
        }> = tools.map((tool) => ({ kind: "go", tool }));
        if (includeBackgroundState) {
          allTools.push({
            kind: "background_state",
            tool: {
              name: "background_state",
              description: backgroundStateDescription,
              inputSchema: backgroundStateSchema,
            },
          });
        }
        allTools.sort((a, b) =>
          a.tool.name < b.tool.name ? -1 : a.tool.name > b.tool.name ? 1 : 0,
        );

        const registrations = Effect.gen(function* () {
          const mcp = yield* McpServer.McpServer;
          for (const item of allTools) {
            yield* mcp.addTool({
              tool: new McpSchema.Tool({
                name: item.tool.name,
                description: item.tool.description,
                inputSchema: item.tool.inputSchema,
                _meta: { "anthropic/alwaysLoad": true },
              }),
              annotations: Context.empty(),
              handle: (payload) =>
                Effect.gen(function* () {
                  const current = entries.get(key);
                  if (current === undefined || current.portsOnly) {
                    return new McpSchema.CallToolResult({
                      content: [{ type: "text", text: "The MCP key is closed." }],
                      isError: true,
                    });
                  }
                  const args = yield* decodeJsonObject(payload).pipe(
                    Effect.catch(() => Effect.succeed<Schema.JsonObject>({})),
                  );
                  return item.kind === "background_state"
                    ? yield* handleBackgroundState(current.caller, args)
                    : yield* handleGoTool(current.caller, item.tool.name, args);
                }),
            });
          }
        });

        const serverLayer = McpServer.layerHttp({
          name: "mobius",
          version: "0.1.0",
          path: "/",
          protocols: [McpProtocol.v2026_07_28, McpProtocol.v2025_11_25],
          allowSubscriptions: false,
          cacheHints: { tools: { ttl: 0, cacheScope: "private" } },
          registrations: Layer.effectDiscard(registrations),
        });

        const memoMap = yield* Layer.makeMemoMap;
        return yield* HttpRouter.toHttpEffect(serverLayer).pipe(
          Effect.provideService(Layer.CurrentMemoMap, memoMap),
          Scope.provide(keyScope),
        );
      });

      const openPorts = Effect.fn("McpHost.openPorts")(function* (requestedKey?: string) {
        const key = requestedKey !== undefined && requestedKey !== "" ? requestedKey : randomKey();
        const existing = entries.get(key);
        if (existing !== undefined) {
          yield* closeEntry(key, existing);
        }
        const listed = yield* Deferred.make<string, McpKeyNotFound>();
        entries.set(key, {
          portsOnly: true,
          caller: { session: "", role: "", hasGhToken: false },
          listed,
          negotiatedProtocol: undefined,
          ports: new Set(),
          scope: undefined,
          httpEffect: undefined,
        });
        return key;
      });

      const closeKey = Effect.fn("McpHost.closeKey")(function* (key: string) {
        const existing = entries.get(key);
        if (existing !== undefined) {
          yield* closeEntry(key, existing);
        }
      });

      const openKey = Effect.fn("McpHost.openKey")(function* (caller: Caller) {
        const tools = yield* goSocket
          .toolsList({ session: caller.session, role: caller.role })
          .pipe(Effect.mapError((error) => new McpHostFailed({ error: error.message })));
        const key = randomKey();
        const keyScope = yield* Scope.make();
        const listed = yield* Deferred.make<string, McpKeyNotFound>();
        const httpEffect = yield* buildMcpHttpEffect(
          key,
          tools,
          backgroundRoles.has(caller.role),
          keyScope,
        ).pipe(
          Effect.onError(() => Scope.close(keyScope, Exit.void).pipe(Effect.ignore)),
          Effect.mapError((cause) => new McpHostFailed({ error: String(cause) })),
        );
        entries.set(key, {
          portsOnly: false,
          caller,
          listed,
          negotiatedProtocol: undefined,
          ports: new Set(),
          scope: keyScope,
          httpEffect,
        });
        return key;
      });

      const setCaller = (key: string, caller: Caller) =>
        Effect.sync(() => {
          const entry = entries.get(key);
          if (entry !== undefined && !entry.portsOnly) {
            const previousSession = entry.caller.session;
            entry.caller = caller;
            if (previousSession !== "" && previousSession !== caller.session) {
              backgroundSessions.delete(previousSession);
            }
          }
        });

      const waitListed = Effect.fn("McpHost.waitListed")(function* (key: string) {
        const entry = entries.get(key);
        if (entry === undefined || entry.portsOnly) {
          return yield* new McpKeyNotFound({ error: "404 page not found" });
        }
        return yield* Deferred.await(entry.listed);
      });

      const handleMcp = Effect.fn("McpHost.handleMcp")(function* (key: string) {
        const entry = entries.get(key);
        if (entry === undefined || entry.portsOnly || entry.httpEffect === undefined) {
          return notFoundResponse();
        }
        const request = yield* HttpServerRequest.HttpServerRequest;
        const bodyText = yield* request.text.pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Read the MCP request body failed").pipe(
              Effect.annotateLogs({ key, error: String(cause) }),
              Effect.as<string | undefined>(undefined),
            ),
          ),
        );
        if (bodyText === undefined) {
          return HttpServerResponse.text("Bad Request\n", {
            status: 400,
            contentType: "text/plain; charset=utf-8",
          });
        }
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(request.headers)) {
          if (Predicate.isString(value)) {
            headers[name] = value;
          }
        }

        let method: string | undefined;
        let finalBody = bodyText;
        const protocolHeader = headers["mcp-protocol-version"];
        const parsed = bodyText !== "" ? decodeJsonStringOption(bodyText) : Option.none();
        if (request.method === "POST" && Option.isSome(parsed)) {
          const rpc = parsed.value;
          method = Predicate.isString(rpc.method) ? rpc.method : undefined;
          if (
            method === "initialize" &&
            isJsonObject(rpc.params) &&
            Predicate.isString(rpc.params.protocolVersion)
          ) {
            entry.negotiatedProtocol = rpc.params.protocolVersion;
          }
          if (method === "tools/list") {
            yield* Deferred.succeed(
              entry.listed,
              protocolHeader ?? entry.negotiatedProtocol ?? "2025-11-25",
            );
          }
          const rewritten = rewriteToolArgs(
            rpc,
            method,
            protocolHeader,
            headers["mcp-session-id"] !== undefined,
          );
          if (rewritten.mutated) {
            finalBody = JSON.stringify(rewritten.body);
          }
          for (const [name, value] of Object.entries(rewritten.headers)) {
            headers[name] = value;
          }
          if (headers["content-length"] !== undefined) {
            delete headers["content-length"];
          }
        }

        const webInit: RequestInit = {
          method: request.method,
          headers,
          body: request.method === "GET" || request.method === "HEAD" ? undefined : finalBody,
        };
        const innerRequest = HttpServerRequest.fromWeb(new Request("http://mobius/", webInit));
        const response = yield* entry.httpEffect.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, innerRequest),
          Effect.catchTag("HttpServerError", (error) =>
            Effect.logWarning("The MCP server request failed").pipe(
              Effect.annotateLogs({ key, error: String(error) }),
              Effect.as(
                HttpServerResponse.text("Bad Request\n", {
                  status: 400,
                  contentType: "text/plain; charset=utf-8",
                }),
              ),
            ),
          ),
        );

        if (
          method === "tools/list" &&
          response.status === 200 &&
          response.body._tag === "Uint8Array" &&
          protocolHeader !== "2026-07-28"
        ) {
          const text = new TextDecoder().decode(response.body.body);
          const decodedResponse = decodeJsonStringOption(text);
          if (Option.isSome(decodedResponse) && isJsonObject(decodedResponse.value.result)) {
            const result = decodedResponse.value.result;
            if (result.ttlMs === undefined || result.cacheScope === undefined) {
              const updated = JSON.stringify({
                ...decodedResponse.value,
                result: { ttlMs: 0, cacheScope: "private", ...result },
              });
              return HttpServerResponse.text(updated, {
                status: response.status,
                headers: response.headers,
                contentType: "application/json",
              });
            }
          }
        }

        return response;
      });

      const handleGhToken = Effect.fn("McpHost.handleGhToken")(function* (key: string) {
        const entry = entries.get(key);
        if (entry === undefined || entry.portsOnly || !entry.caller.hasGhToken) {
          return notFoundResponse();
        }
        return yield* goSocket.ghToken(entry.caller.session).pipe(
          Effect.map((token) =>
            HttpServerResponse.text(token, {
              status: 200,
              contentType: "text/plain; charset=utf-8",
            }),
          ),
          Effect.catchTag("GoSocketError", (error) =>
            Effect.succeed(
              HttpServerResponse.text(`${error.message}\n`, {
                status: 500,
                contentType: "text/plain; charset=utf-8",
              }),
            ),
          ),
        );
      });

      const handlePorts = Effect.fn("McpHost.handlePorts")(function* (key: string) {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const countText = new URL(request.url, "http://mobius").searchParams.get("count") ?? "";
        if (!/^\d+$/.test(countText)) {
          return HttpServerResponse.text("count must be a positive integer\n", {
            status: 400,
            contentType: "text/plain; charset=utf-8",
          });
        }
        const count = Number(countText);
        if (!Number.isSafeInteger(count) || count < 1) {
          return HttpServerResponse.text("count must be a positive integer\n", {
            status: 400,
            contentType: "text/plain; charset=utf-8",
          });
        }

        return yield* portSemaphore.withPermits(1)(
          Effect.sync(() => {
            const entry = entries.get(key);
            if (entry === undefined) {
              return notFoundResponse();
            }
            const held = new Set<number>();
            for (const other of entries.values()) {
              for (const port of other.ports) {
                held.add(port);
              }
            }
            const reserved: Array<number> = [];
            for (let port = firstPort; port <= lastPort && reserved.length < count; port++) {
              if (held.has(port)) {
                continue;
              }
              if (tryReservePort(port)) {
                reserved.push(port);
              }
            }
            if (reserved.length < count) {
              return HttpServerResponse.text(
                `the range ${firstPort}-${lastPort} has no ${count} free ports\n`,
                {
                  status: 503,
                  contentType: "text/plain; charset=utf-8",
                },
              );
            }
            for (const port of reserved) {
              entry.ports.add(port);
            }
            return HttpServerResponse.text(reserved.map((port) => `${port}\n`).join(""), {
              status: 200,
              contentType: "text/plain; charset=utf-8",
            });
          }),
        );
      });

      const backgroundRunning = (session: string) =>
        Effect.sync(() => backgroundSessions.get(session));

      return McpHost.of({
        openPorts,
        closeKey,
        openKey,
        setCaller,
        waitListed,
        handleMcp,
        handleGhToken,
        handlePorts,
        backgroundRunning,
      });
    }),
  );
}
