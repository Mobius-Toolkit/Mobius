import { BunHttpServer } from "@effect/platform-bun";
import { Clock, Context, Deferred, Effect, Layer, Schema, Stream } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { NetAddress } from "effect/net";

class BrokenDownload extends Schema.TaggedError<BrokenDownload>()("BrokenDownload", {}) {}

const part = new TextEncoder().encode("partial");
const model = new TextEncoder().encode("model");

// Serves a speech model file at each path.
export const makeFakeModel = Effect.gen(function* () {
  const state: {
    downloads: number;
    broken: boolean;
    stalled: boolean;
    held: Deferred.Deferred<void> | undefined;
    requests: string[];
  } = { downloads: 0, broken: false, stalled: false, held: undefined, requests: [] };
  const server = yield* BunHttpServer.make({ hostname: "127.0.0.1", port: 0 });

  yield* server.serve(
    Effect.gen(function* () {
      state.downloads++;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const at = yield* Clock.currentTimeMillis;
      state.requests.push(`${at} ${request.method} ${request.url}`);
      if (state.held !== undefined) {
        yield* Deferred.await(state.held);
      }
      if (state.broken) {
        return HttpServerResponse.stream(
          Stream.make(part).pipe(Stream.concat(Stream.fail(new BrokenDownload()))),
          { contentLength: 100 },
        );
      }
      if (state.stalled) {
        return HttpServerResponse.stream(Stream.make(part).pipe(Stream.concat(Stream.never)), {
          contentLength: 100,
        });
      }
      return HttpServerResponse.uint8Array(model, { headers: { connection: "close" } });
    }),
  );

  const release = Effect.suspend(() => {
    const held = state.held;
    state.held = undefined;
    return held === undefined ? Effect.void : Deferred.succeed(held, undefined);
  });
  // The server waits for its held requests when it stops.
  yield* Effect.addFinalizer(() => release);

  if (!NetAddress.isInetAddressV4(server.address)) {
    return yield* Effect.die("The fake model server listens on an IPv4 address.");
  }
  return {
    url: `http://127.0.0.1:${server.address.port}/`,
    // The server waits for release before it answers.
    hold: Effect.sync(() => {
      state.held = Deferred.makeUnsafe<void>();
    }),
    release,
    // The server closes the connection before it sends the full file.
    setBroken: (broken: boolean) =>
      Effect.sync(() => {
        state.broken = broken;
      }),
    // The server sends a part of the file and then nothing, with the connection open.
    setStalled: (stalled: boolean) =>
      Effect.sync(() => {
        state.stalled = stalled;
      }),
    downloads: Effect.sync(() => state.downloads),
    requests: Effect.sync(() => state.requests.join("; ")),
  };
});

export class FakeModel extends Context.Service<FakeModel, Effect.Success<typeof makeFakeModel>>()(
  "mobius/server/test/FakeModel",
) {
  static readonly layer = Layer.effect(FakeModel, makeFakeModel);
}
