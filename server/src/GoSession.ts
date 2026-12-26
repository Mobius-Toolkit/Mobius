import { BunHttpClient } from "@effect/platform-bun";
import { Config, Context, Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { PauseSession, RoleHarnesses } from "./api/Pauses.ts";
import { GoSocketError } from "./GoSocket.ts";

const SessionAnswer = Schema.Struct({ session: Schema.NullOr(PauseSession) });
const MovesAnswer = Schema.Struct({ moves: Schema.Boolean });
const RolesAnswer = Schema.Struct({ roles: Schema.Array(RoleHarnesses) });
const CountedAnswer = Schema.Struct({ counted: Schema.Boolean });
const ErrorBody = Schema.Struct({ error: Schema.String });

const decodeError = HttpClientResponse.schemaBodyJson(ErrorBody);

// How the drain counts a session: "count" counts it again, "uncount" stops the count, and "draining" stops the count
// while the drain is on.
export type CountMode = "count" | "uncount" | "draining";

// The reads and writes of the Go roles that the prompt loop needs while a session waits for a pause. The Go server
// keeps the state that they read until the roles move.
export class GoSession extends Context.Service<
  GoSession,
  {
    // pauseSession gives the fields of the session for the message of a pause, or none for a session that saves its chat.
    readonly pauseSession: (
      session: number,
    ) => Effect.Effect<typeof PauseSession.Type | null, GoSocketError>;
    // movesOnPause tells if the session goes on another Harness while its Harness has a pause.
    readonly movesOnPause: (session: number) => Effect.Effect<boolean, GoSocketError>;
    readonly pauseRoles: Effect.Effect<ReadonlyArray<typeof RoleHarnesses.Type>, GoSocketError>;
    // pauseShown shows the end of the pause that the session waits for in its queue reason, or clears the reason with
    // none.
    readonly pauseShown: (
      session: number,
      until: string | null,
    ) => Effect.Effect<void, GoSocketError>;
    // count gives false when the session must count again after seal.
    // auth gives the account notification of the session to the Go host, and holds until the host handled it.
    readonly auth: (
      session: number,
      status: { readonly kind: string; readonly label: string; readonly detail: string },
    ) => Effect.Effect<void, GoSocketError>;
    readonly count: (session: number, mode: CountMode) => Effect.Effect<boolean, GoSocketError>;
  }
>()("mobius/server/GoSession") {
  static readonly make = Effect.gen(function* () {
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.mapRequest(HttpClientRequest.prependUrl("http://go")),
    );

    const post = Effect.fn("GoSession.post")(function* (path: string, payload: Schema.Json) {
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

    const read = <A, I>(schema: Schema.Codec<A, I>) =>
      Effect.fn("GoSession.read")(function* (path: string, payload: Schema.Json) {
        const response = yield* post(path, payload);
        return yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
          Effect.mapError((cause) => new GoSocketError({ message: String(cause) })),
        );
      });

    const readSession = read(SessionAnswer);
    const readMoves = read(MovesAnswer);
    const readRoles = read(RolesAnswer);
    const readCounted = read(CountedAnswer);

    return GoSession.of({
      pauseSession: (session) =>
        readSession(`/internal/sessions/${session}/pause-session`, {}).pipe(
          Effect.map((answer) => answer.session),
        ),
      movesOnPause: (session) =>
        readMoves(`/internal/sessions/${session}/moves`, {}).pipe(
          Effect.map((answer) => answer.moves),
        ),
      pauseRoles: readRoles("/internal/pause-roles", {}).pipe(Effect.map((answer) => answer.roles)),
      pauseShown: (session, until) =>
        post(`/internal/sessions/${session}/pause-shown`, { until }).pipe(Effect.asVoid),
      auth: (session, status) =>
        post(`/internal/sessions/${session}/auth`, status).pipe(Effect.asVoid),
      count: (session, mode) =>
        readCounted(`/internal/sessions/${session}/count`, { mode }).pipe(
          Effect.map((answer) => answer.counted),
        ),
    });
  });

  static readonly layer = Layer.unwrap(
    Effect.gen(function* () {
      const socket = yield* Config.String("MOBIUS_GO_SOCKET");
      return Layer.effect(GoSession, GoSession.make).pipe(
        Layer.provide(BunHttpClient.layerOptions({ unix: socket })),
      );
    }),
  );
}
