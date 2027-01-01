import { BunHttpClient } from "@effect/platform-bun";
import { Config, Context, Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ResearcherSettings } from "./api/Researchers.ts";
import { OpenBinding, OpenSpec } from "./api/SessionOpen.ts";
import { GoSocketError } from "./GoSocket.ts";

const Registered = Schema.Struct({ dir: Schema.String, settings: ResearcherSettings });
const Prepared = Schema.Struct({ over: Schema.Boolean, prompt: Schema.String });
const ErrorBody = Schema.Struct({ error: Schema.String });

const decodeError = HttpClientResponse.schemaBodyJson(ErrorBody);
const decodeRegistered = HttpClientResponse.schemaBodyJson(Registered);
const decodePrepared = HttpClientResponse.schemaBodyJson(Prepared);

// The steps of a Triager that the Go host still owns: the roles read the session of a Triager, and the reads of the issue,
// the prompt and the comment on the issue come from Go.
export class GoTriagers extends Context.Service<
  GoTriagers,
  {
    // register gives the Go host the session row of a Triager, so the Go routes of the session find it. level is the
    // level of the binding. It gives the scratch directory of the session and the limits and the texts of Go.
    readonly register: (request: {
      readonly session: number;
      readonly spec: typeof OpenSpec.Type;
      readonly binding: typeof OpenBinding.Type;
      readonly level: string;
    }) => Effect.Effect<typeof Registered.Type, GoSocketError>;
    // prepare reads the issue and its comments, and gives the prompt of the turn. over tells that the triage ended, and
    // that the turn needs no prompt.
    readonly prepare: (request: {
      readonly repository: string;
      readonly number: number;
    }) => Effect.Effect<typeof Prepared.Type, GoSocketError>;
    // finish gives the text of the last reply of the turn to the issue as a comment, when the issue is still in the triage.
    readonly finish: (request: {
      readonly repository: string;
      readonly number: number;
      readonly text: string;
    }) => Effect.Effect<void, GoSocketError>;
  }
>()("mobius/server/GoTriagers") {
  static readonly make = Effect.gen(function* () {
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.mapRequest(HttpClientRequest.prependUrl("http://go")),
    );

    const post = Effect.fn("GoTriagers.post")(function* (path: string, payload: Schema.Json) {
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

    return GoTriagers.of({
      register: (request) =>
        post("/internal/triagers/register", request).pipe(
          Effect.flatMap((response) =>
            decodeRegistered(response).pipe(
              Effect.mapError((cause) => new GoSocketError({ message: String(cause) })),
            ),
          ),
        ),
      prepare: (request) =>
        post("/internal/triagers/prepare", request).pipe(
          Effect.flatMap((response) =>
            decodePrepared(response).pipe(
              Effect.mapError((cause) => new GoSocketError({ message: String(cause) })),
            ),
          ),
        ),
      finish: (request) => post("/internal/triagers/finish", request).pipe(Effect.asVoid),
    });
  });

  static readonly layer = Layer.unwrap(
    Effect.gen(function* () {
      const socket = yield* Config.String("MOBIUS_GO_SOCKET");
      return Layer.effect(GoTriagers, GoTriagers.make).pipe(
        Layer.provide(BunHttpClient.layerOptions({ unix: socket })),
      );
    }),
  );
}
