import { BunHttpClient } from "@effect/platform-bun";
import { Config, Context, Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { GoSocketError } from "./GoSocket.ts";

const ErrorBody = Schema.Struct({ error: Schema.String });
const decodeError = HttpClientResponse.schemaBodyJson(ErrorBody);

const failed = <E>(cause: E) => new GoSocketError({ message: String(cause) });

// The Go program keeps the Lead events and the chats.
export class GoSkills extends Context.Service<
  GoSkills,
  {
    // addLeadEvent adds a Lead event of the kind to the Workstream. The event has no issue when issue is 0, and the
    // time at when it is given.
    readonly addLeadEvent: (event: {
      readonly workstreamRepository: string;
      readonly workstream: number;
      readonly repository: string;
      readonly issue: number;
      readonly kind: string;
      readonly text: string;
      readonly at?: string;
    }) => Effect.Effect<void, GoSocketError>;
    // postChangelog adds the text to the Coordinator chat of the organization as the message Changelog.
    readonly postChangelog: (
      organization: string,
      text: string,
    ) => Effect.Effect<void, GoSocketError>;
  }
>()("mobius/server/GoSkills") {
  static readonly make = Effect.gen(function* () {
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.mapRequest(HttpClientRequest.prependUrl("http://go")),
    );

    const post = Effect.fn("GoSkills.post")(function* (path: string, payload: Schema.Json) {
      const request = yield* HttpClientRequest.post(path).pipe(
        HttpClientRequest.bodyJson(payload),
        Effect.mapError(failed),
      );
      const response = yield* client.execute(request).pipe(Effect.mapError(failed));
      if (response.status >= 200 && response.status < 300) {
        return;
      }
      const message = yield* decodeError(response).pipe(
        Effect.map((body) => body.error),
        Effect.catch(() => Effect.succeed(`HTTP ${response.status}`)),
      );
      return yield* new GoSocketError({ message });
    });

    return GoSkills.of({
      addLeadEvent: ({ at, ...event }) =>
        post("/internal/lead-events", { ...event, links: [], ...(at === undefined ? {} : { at }) }),
      postChangelog: (organization, text) =>
        post("/internal/changelog/post", { organization, text }),
    });
  });

  static readonly layer = Layer.unwrap(
    Effect.gen(function* () {
      const socket = yield* Config.String("MOBIUS_GO_SOCKET");
      return Layer.effect(GoSkills, GoSkills.make).pipe(
        Layer.provide(BunHttpClient.layerOptions({ unix: socket })),
      );
    }),
  );
}
