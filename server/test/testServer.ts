import { BunHttpClient } from "@effect/platform-bun";
import { Context, Effect, FileSystem, Layer, Path, Schedule, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { installFakeAgents } from "./agentKit.ts";
import { makeFakeGitHub } from "./FakeGitHub.ts";
import { makeFakeGo } from "./FakeGo.ts";
import { makeFakeModel } from "./FakeModel.ts";
import { testDatabase } from "./testDatabase.ts";
import { freeAddress, installFakeWhisper } from "./whisperKit.ts";

const roleMaxes: ReadonlyArray<readonly [string, number]> = [
  ["lead", 8],
  ["coordinator", 4],
  ["triager", 12],
  ["implementer", 2],
  ["researcher", 2],
  ["reviewer", 2],
  ["judge", 2],
  ["curator", 2],
  ["diagnoser", 2],
  ["operator", 2],
];

// The Roles of config.toml of the test server.
export const baseRoles = roleMaxes.map(([role, max]) => ({
  role,
  harness: "claude-code",
  model: "opus",
  effort: "high",
  context: 0,
  max,
}));

export class TestServerError extends Schema.TaggedError<TestServerError>()("TestServerError", {
  cause: Schema.Defect(),
}) {}

export interface TestServerSettings {
  // The directory bin of the server has the program whisper-server of the tests.
  readonly whisper?: boolean;
  // The directory bin of the server has the Harness commands of the fake agent.
  readonly agents?: boolean;
  // More environment of the server. The fake agent reads its MOBIUS_FAKE_* names from it.
  readonly env?: Readonly<Record<string, string>>;
}

// The server finds whisper-server only in the directory bin, and it downloads its models from the fake model servers
// and listens on free addresses, so a test never starts a real whisper-server or reads the real addresses. It reads
// GitHub only from the fake GitHub.
export const makeTestServer = Effect.fn("makeTestServer")(function* (settings: TestServerSettings) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { directory, file } = yield* testDatabase;
  const socket = path.join(directory, "bun.sock");
  const bin = path.join(directory, "bin");
  yield* fs.makeDirectory(bin);
  const program = settings.whisper === true ? yield* installFakeWhisper(bin) : undefined;
  if (settings.agents === true) {
    yield* installFakeAgents(bin);
  }
  const model = yield* makeFakeModel;
  const vad = yield* makeFakeModel;
  const address = yield* freeAddress;
  const draftAddress = yield* freeAddress;
  const github = yield* makeFakeGitHub;
  const goSocket = path.join(directory, "go.sock");
  const go = yield* makeFakeGo(goSocket);

  const process = yield* spawner
    .spawn(
      ChildProcess.make("bun", [path.resolve(import.meta.dirname, "../src/main.ts")], {
        env: {
          MOBIUS_DB: file,
          MOBIUS_SOCKET: socket,
          MOBIUS_AGENT_PATH: bin,
          MOBIUS_GITHUB_API_URL: github.url,
          MOBIUS_GO_SOCKET: goSocket,
          MOBIUS_UI_URL: "https://mobius.example.com",
          MOBIUS_ROLES: JSON.stringify(baseRoles),
          MOBIUS_TRUSTED_USERS: "[]",
          MOBIUS_TRUSTED_BOTS: "[]",
          MOBIUS_POLL_SECONDS: "30",
          MOBIUS_HOUSEKEEPER_SECONDS: "3600",
          MOBIUS_WHISPER_MODELS_URL: model.url,
          MOBIUS_WHISPER_VAD_URL: `${vad.url}vad`,
          MOBIUS_WHISPER_ADDRESS: address,
          MOBIUS_WHISPER_DRAFT_ADDRESS: draftAddress,
          ...settings.env,
        },
        extendEnv: true,
        stdout: "ignore",
        stderr: "inherit",
      }),
    )
    .pipe(Effect.mapError((cause) => new TestServerError({ cause })));

  const context = yield* Layer.build(BunHttpClient.layerOptions({ unix: socket }));
  const client = Context.get(context, HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.prependUrl("http://localhost")),
  );

  yield* client.get("/internal/health").pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 400 }),
    Effect.mapError((cause) => new TestServerError({ cause })),
  );

  return {
    directory,
    file,
    socket,
    client,
    process,
    go: go.calls,
    fakeGo: go,
    whisper: {
      program,
      bin,
      dir: path.join(directory, "whisper"),
      model,
      vad,
      address,
      draftAddress,
    },
  };
});

export const testServer = makeTestServer({});

export class TestServer extends Context.Service<TestServer, Effect.Success<typeof testServer>>()(
  "mobius/server/test/TestServer",
) {
  static readonly layer = Layer.effect(TestServer, testServer);
}
