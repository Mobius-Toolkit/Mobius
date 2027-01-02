import { BunHttpClient } from "@effect/platform-bun";
import { Config, Context, Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { OpenBinding, OpenSpec } from "./api/SessionOpen.ts";
import { PromptImage } from "./api/Sessions.ts";
import { GoSocketError } from "./GoSocket.ts";

// gone tells that the task ended, so the Reviewer has nothing to review. note is the text that tells an agent with no
// image support about the images.
const Prepared = Schema.Struct({
  gone: Schema.Boolean,
  prompt: Schema.String,
  images: Schema.Array(PromptImage),
  note: Schema.String,
});
const Needs = Schema.Struct({ reported: Schema.Boolean });
const ErrorBody = Schema.Struct({ error: Schema.String });

const decodeError = HttpClientResponse.schemaBodyJson(ErrorBody);
const decodePrepared = HttpClientResponse.schemaBodyJson(Prepared);
const decodeNeeds = HttpClientResponse.schemaBodyJson(Needs);

// The steps of a Reviewer that the Go host still owns: the comment of the review round, the prompt with the Brief, the
// issue, the review threads and the attachments, and the state of the tool report_deployment_needs.
export class GoReviewers extends Context.Service<
  GoReviewers,
  {
    // register gives the Go host the session row of the Reviewer of task, so the Go routes of the session find it and
    // the tools of the Reviewer keep their state. level is the level of the binding.
    readonly register: (request: {
      readonly task: number;
      readonly session: number;
      readonly spec: typeof OpenSpec.Type;
      readonly binding: typeof OpenBinding.Type;
      readonly level: string;
      readonly pullRequest: number;
      readonly head: string;
    }) => Effect.Effect<void, GoSocketError>;
    // prepare posts the comment of the review round and gives the prompt of the Reviewer of task. base is the base
    // commit of the diff.
    readonly prepare: (request: {
      readonly task: number;
      readonly base: string;
    }) => Effect.Effect<typeof Prepared.Type, GoSocketError>;
    // needs tells if the Reviewer of task made a valid report_deployment_needs call.
    readonly needs: (request: {
      readonly task: number;
    }) => Effect.Effect<typeof Needs.Type, GoSocketError>;
  }
>()("mobius/server/GoReviewers") {
  static readonly make = Effect.gen(function* () {
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.mapRequest(HttpClientRequest.prependUrl("http://go")),
    );

    const post = Effect.fn("GoReviewers.post")(function* (path: string, payload: Schema.Json) {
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

    return GoReviewers.of({
      register: (request) => post("/internal/reviewers/register", request).pipe(Effect.asVoid),
      prepare: (request) =>
        post("/internal/reviewers/prepare", request).pipe(
          Effect.flatMap((response) =>
            decodePrepared(response).pipe(
              Effect.mapError((cause) => new GoSocketError({ message: String(cause) })),
            ),
          ),
        ),
      needs: (request) =>
        post("/internal/reviewers/needs", request).pipe(
          Effect.flatMap((response) =>
            decodeNeeds(response).pipe(
              Effect.mapError((cause) => new GoSocketError({ message: String(cause) })),
            ),
          ),
        ),
    });
  });

  static readonly layer = Layer.unwrap(
    Effect.gen(function* () {
      const socket = yield* Config.String("MOBIUS_GO_SOCKET");
      return Layer.effect(GoReviewers, GoReviewers.make).pipe(
        Layer.provide(BunHttpClient.layerOptions({ unix: socket })),
      );
    }),
  );
}
