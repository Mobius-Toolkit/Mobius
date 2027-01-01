import { BunHttpClient } from "@effect/platform-bun";
import { Config, Context, Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { OpenBinding, OpenSpec } from "./api/SessionOpen.ts";
import { PromptImage } from "./api/Sessions.ts";
import { GoSocketError } from "./GoSocket.ts";

const Prepared = Schema.Struct({ prompt: Schema.String, images: Schema.Array(PromptImage) });
const ErrorBody = Schema.Struct({ error: Schema.String });

const decodeError = HttpClientResponse.schemaBodyJson(ErrorBody);
const decodePrepared = HttpClientResponse.schemaBodyJson(Prepared);

// The steps of a Researcher that the Go host still owns: the roles read the session of a Researcher, the worktree and
// the Brief with its attachments come from Go, and so does the delivery of the report.
export class GoResearchers extends Context.Service<
  GoResearchers,
  {
    // register gives the Go host the session row of a Researcher, so the Go routes of the session find it. level is the
    // level of the binding.
    readonly register: (request: {
      readonly session: number;
      readonly spec: typeof OpenSpec.Type;
      readonly binding: typeof OpenBinding.Type;
      readonly level: string;
    }) => Effect.Effect<void, GoSocketError>;
    // prepare adds the worktree of the session at the default branch of the repository. It gives the prompt with the
    // sections of the repository, the Brief and the question, and the images of the attachments.
    readonly prepare: (request: {
      readonly session: number;
      readonly repository: string;
      readonly dir: string;
      readonly question: string;
    }) => Effect.Effect<typeof Prepared.Type, GoSocketError>;
    readonly removeCopy: (request: {
      readonly repository: string;
      readonly dir: string;
    }) => Effect.Effect<void, GoSocketError>;
    // deliver gives the report to the chat of the Workstream, or to the issue of the Triager.
    readonly deliver: (request: {
      readonly role: string;
      readonly organization: string;
      readonly workstreamRepository: string;
      readonly workstream: number;
      readonly issue: number | null;
      readonly repository: string;
      readonly id: number;
      readonly question: string;
      readonly report: string;
    }) => Effect.Effect<void, GoSocketError>;
  }
>()("mobius/server/GoResearchers") {
  static readonly make = Effect.gen(function* () {
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.mapRequest(HttpClientRequest.prependUrl("http://go")),
    );

    const post = Effect.fn("GoResearchers.post")(function* (path: string, payload: Schema.Json) {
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

    return GoResearchers.of({
      register: (request) => post("/internal/researchers/register", request).pipe(Effect.asVoid),
      prepare: (request) =>
        post("/internal/researchers/prepare", request).pipe(
          Effect.flatMap((response) =>
            decodePrepared(response).pipe(
              Effect.mapError((cause) => new GoSocketError({ message: String(cause) })),
            ),
          ),
        ),
      removeCopy: (request) =>
        post("/internal/researchers/remove-copy", request).pipe(Effect.asVoid),
      deliver: (request) => post("/internal/researchers/deliver", request).pipe(Effect.asVoid),
    });
  });

  static readonly layer = Layer.unwrap(
    Effect.gen(function* () {
      const socket = yield* Config.String("MOBIUS_GO_SOCKET");
      return Layer.effect(GoResearchers, GoResearchers.make).pipe(
        Layer.provide(BunHttpClient.layerOptions({ unix: socket })),
      );
    }),
  );
}
