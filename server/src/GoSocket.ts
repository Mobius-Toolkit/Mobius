import { BunHttpClient } from "@effect/platform-bun";
import { Config, Context, Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

export const ChatLink = Schema.Struct({
  text: Schema.String,
  kind: Schema.String,
  repository: Schema.String,
  number: Schema.Int,
  name: Schema.String,
});

export const ChatRecord = Schema.Struct({
  text: Schema.String,
  chats: Schema.Array(
    Schema.Struct({
      organization: Schema.String,
      repository: Schema.String,
      workstream: Schema.Int,
    }),
  ),
  links: Schema.Array(ChatLink),
});

export class GoSocketFailed extends Schema.TaggedError<GoSocketFailed>()("GoSocketFailed", {
  cause: Schema.Defect(),
}) {}

// A failed call after a successful write is logged and does not change the answer of the route.
export class GoSocket extends Context.Service<
  GoSocket,
  {
    readonly publishWorkstreams: Effect.Effect<void>;
    readonly record: (record: typeof ChatRecord.Type) => Effect.Effect<void>;
  }
>()("mobius/server/GoSocket") {
  static readonly make = Effect.gen(function* () {
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.mapRequest(HttpClientRequest.prependUrl("http://go")),
      HttpClient.filterStatusOk,
    );

    const send = (path: string, request: HttpClientRequest.HttpClientRequest) =>
      client.execute(request).pipe(
        Effect.asVoid,
        Effect.mapError((cause) => new GoSocketFailed({ cause })),
        Effect.catchTag("GoSocketFailed", (error) =>
          Effect.logWarning("The call to the Go server failed").pipe(
            Effect.annotateLogs({ path, error: String(error.cause) }),
          ),
        ),
      );

    return GoSocket.of({
      publishWorkstreams: send(
        "/internal/publish",
        HttpClientRequest.post("/internal/publish").pipe(
          HttpClientRequest.bodyJsonUnsafe({ workstreams: true }),
        ),
      ),
      record: (record) =>
        HttpClientRequest.post("/internal/records").pipe(
          HttpClientRequest.bodyJson(record),
          Effect.flatMap((request) => send("/internal/records", request)),
          Effect.catchTag("HttpBodyError", (error) =>
            Effect.logWarning("The record is not valid JSON").pipe(
              Effect.annotateLogs({ error: String(error) }),
            ),
          ),
        ),
    });
  });

  static readonly layer = Layer.unwrap(
    Effect.gen(function* () {
      const socket = yield* Config.String("MOBIUS_GO_SOCKET");
      return Layer.effect(GoSocket, GoSocket.make).pipe(
        Layer.provide(BunHttpClient.layerOptions({ unix: socket })),
      );
    }),
  );
}
