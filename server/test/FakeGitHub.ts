import { BunHttpServer } from "@effect/platform-bun";
import { Context, Effect, Layer } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { NetAddress } from "effect/net";

export interface RecordedRequest {
  readonly method: string;
  readonly url: string;
}

export interface FakeGitHubState {
  readonly requests: Array<RecordedRequest>;
}

interface Route {
  readonly method: string;
  readonly path: string;
  readonly handler: Effect.Effect<HttpServerResponse.HttpServerResponse>;
}

const routes: ReadonlyArray<Route> = [];

export const makeFakeGitHub = Effect.gen(function* () {
  const state: FakeGitHubState = { requests: [] };
  const server = yield* BunHttpServer.make({ hostname: "127.0.0.1", port: 0 });

  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      state.requests.push({ method: request.method, url: request.url });
      const route = routes.find(
        (candidate) =>
          candidate.method === request.method &&
          candidate.path === new URL(request.url, "http://x").pathname,
      );
      if (route === undefined) {
        return HttpServerResponse.jsonUnsafe({ message: "Not Found" }, { status: 404 });
      }
      return yield* route.handler;
    }),
  );

  if (!NetAddress.isInetAddressV4(server.address)) {
    return yield* Effect.die("The fake GitHub listens on an IPv4 address.");
  }
  return { url: `http://127.0.0.1:${server.address.port}`, state };
});

export class FakeGitHub extends Context.Service<
  FakeGitHub,
  Effect.Success<typeof makeFakeGitHub>
>()("mobius/server/test/FakeGitHub") {
  static readonly layer = Layer.effect(FakeGitHub, makeFakeGitHub);
}
