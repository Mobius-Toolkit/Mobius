import { BunHttpClient } from "@effect/platform-bun";
import { Config, Context, Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { OpenBinding, OpenSpec } from "./api/SessionOpen.ts";
import { GoSocketError } from "./GoSocket.ts";

const Prepared = Schema.Struct({ prompt: Schema.String });
const ErrorBody = Schema.Struct({ error: Schema.String });

const decodeError = HttpClientResponse.schemaBodyJson(ErrorBody);
const decodePrepared = HttpClientResponse.schemaBodyJson(Prepared);

// The steps of a Judge that the Go host still owns: the items and the verdicts of the batch, the check run step, the
// Brief and the reactions of the comments.
export class GoJudges extends Context.Service<
  GoJudges,
  {
    // register gives the Go host the session row of the Judge of task, so the Go routes of the session find it and
    // the tool submit_verdicts keeps its verdicts. level is the level of the binding.
    readonly register: (request: {
      readonly task: number;
      readonly session: number;
      readonly spec: typeof OpenSpec.Type;
      readonly binding: typeof OpenBinding.Type;
      readonly level: string;
    }) => Effect.Effect<void, GoSocketError>;
    // prepare sets the step of the check run, adds the reactions of the comments of the items, and gives the prompt of
    // the Judge of task.
    readonly prepare: (request: {
      readonly task: number;
    }) => Effect.Effect<typeof Prepared.Type, GoSocketError>;
  }
>()("mobius/server/GoJudges") {
  static readonly make = Effect.gen(function* () {
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.mapRequest(HttpClientRequest.prependUrl("http://go")),
    );

    const post = Effect.fn("GoJudges.post")(function* (path: string, payload: Schema.Json) {
      const request = yield* HttpClientRequest.post(path).pipe(
        HttpClientRequest.bodyJson(payload),
        Effect.mapError((cause) => new GoSocketError({ message: String(cause) })),
      );
      const response = yield* client
        .execute(request)
        .pipe(Effect.mapError((cause) => new GoSocketError({ message: String(cause) })));
      if (response.status >= 200 && response.status < 300) {
        return response;
      }
      const message = yield* decodeError(response).pipe(
        Effect.map((body) => body.error),
        Effect.catch(() => Effect.succeed(`HTTP ${response.status}`)),
      );
      return yield* new GoSocketError({ message });
    });

    return GoJudges.of({
      register: (request) => post("/internal/judges/register", request).pipe(Effect.asVoid),
      prepare: (request) =>
        post("/internal/judges/prepare", request).pipe(
          Effect.flatMap((response) =>
            decodePrepared(response).pipe(
              Effect.mapError((cause) => new GoSocketError({ message: String(cause) })),
            ),
          ),
        ),
    });
  });

  static readonly layer = Layer.unwrap(
    Effect.gen(function* () {
      const socket = yield* Config.String("MOBIUS_GO_SOCKET");
      return Layer.effect(GoJudges, GoJudges.make).pipe(
        Layer.provide(BunHttpClient.layerOptions({ unix: socket })),
      );
    }),
  );
}
