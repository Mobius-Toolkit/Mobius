import { BunHttpClient } from "@effect/platform-bun";
import { Context, Effect, Layer, Path, Schedule, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { testDatabase } from "./testDatabase.ts";

export class TestServerError extends Schema.TaggedError<TestServerError>()("TestServerError", {
  cause: Schema.Defect(),
}) {}

export const testServer = Effect.gen(function* () {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { directory, file } = yield* testDatabase;
  const socket = path.join(directory, "bun.sock");

  yield* spawner
    .spawn(
      ChildProcess.make("bun", [path.resolve(import.meta.dirname, "../src/main.ts")], {
        env: { MOBIUS_DB: file, MOBIUS_SOCKET: socket },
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

  return { directory, file, socket, client };
});

export class TestServer extends Context.Service<TestServer, Effect.Success<typeof testServer>>()(
  "mobius/server/test/TestServer",
) {
  static readonly layer = Layer.effect(TestServer, testServer);
}
