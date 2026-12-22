import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Layer, Schema, Stream } from "effect";
import { HttpClientRequest, HttpClientResponse } from "effect/http";
import {
  PromptedSession,
  SessionEvent,
  StartedSession,
  SteeredSession,
  type StartSession,
} from "../src/api/Sessions.ts";
import { makeTestServer, TestServer } from "./testServer.ts";

// The layer of a test suite: the Bun server process with the fake agent as each Harness command. env is more
// environment of the process, and so of each agent.
export const agentServer = (env: Readonly<Record<string, string>> = {}) =>
  Layer.effect(TestServer, makeTestServer({ agents: true, env })).pipe(
    Layer.provideMerge(BunServices.layer),
  );

export const startBody = (
  cwd: string,
  overrides: Partial<typeof StartSession.Type> = {},
): typeof StartSession.Type => ({
  harness: "claude-code",
  contextLimit: 0,
  shortCache: false,
  chrome: false,
  cwd,
  dataDir: cwd,
  mcpUrl: "http://127.0.0.1:1/mcp/key",
  servers: [],
  ghTokenUrl: "",
  ghMark: "",
  portUrl: "",
  startTimeout: 30_000,
  ...overrides,
});

export const workDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped();
});

export const post = Effect.fn("post")(function* (path: string, body: object) {
  const server = yield* TestServer;
  return yield* server.client.execute(
    HttpClientRequest.post(path).pipe(HttpClientRequest.bodyJsonUnsafe(body)),
  );
});

export const startSession = Effect.fn("startSession")(function* (
  cwd: string,
  overrides: Partial<typeof StartSession.Type> = {},
) {
  const response = yield* post("/internal/sessions", startBody(cwd, overrides));
  return yield* HttpClientResponse.schemaBodyJson(StartedSession)(response);
});

export const Failure = Schema.Struct({
  error: Schema.String,
  updates: Schema.optional(Schema.Int),
  acp: Schema.optional(Schema.Struct({ code: Schema.Int, message: Schema.String })),
});

export const prompt = Effect.fn("prompt")(function* (id: string, text: string) {
  const response = yield* post(`/internal/sessions/${id}/prompt`, { text, images: [] });
  return yield* HttpClientResponse.schemaBodyJson(PromptedSession)(response);
});

export const steer = Effect.fn("steer")(function* (id: string, text: string) {
  const response = yield* post(`/internal/sessions/${id}/steer`, { text, startTimeout: 30_000 });
  return yield* HttpClientResponse.schemaBodyJson(SteeredSession)(response);
});

export const decodeEvent = Schema.decodeUnknownEffect(Schema.fromJsonString(SessionEvent));

// The first count session events of the updates route of the session, ignoring the initial open event.
export const events = Effect.fn("events")(function* (id: string, count: number) {
  const server = yield* TestServer;
  const response = yield* server.client.get(`/internal/sessions/${id}/updates`);
  return yield* response.stream.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.mapEffect((line) => decodeEvent(line)),
    Stream.filter((event) => event.type !== "open"),
    Stream.take(count),
    Stream.runCollect,
  );
});

// The text of each agent message chunk of the events.
export const messageText = (list: ReadonlyArray<typeof SessionEvent.Type>) =>
  list
    .flatMap((event) => {
      if (event.type !== "update") {
        return [];
      }
      const text = Schema.decodeUnknownOption(
        Schema.Struct({
          update: Schema.Struct({ content: Schema.Struct({ text: Schema.String }) }),
        }),
      )(event.params);
      return text._tag === "Some" ? [text.value.update.content.text] : [];
    })
    .join("");
