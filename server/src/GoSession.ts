import { BunHttpClient } from "@effect/platform-bun";
import { Config, Context, Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { PauseSession, RoleHarnesses } from "./api/Pauses.ts";
import { OpenInputs, SlotInputs, SlotStarted } from "./api/SessionOpen.ts";
import { SlotWait } from "./api/Slots.ts";
import { type ChatLink, GoSocketError } from "./GoSocket.ts";

const SessionAnswer = Schema.Struct({ session: Schema.NullOr(PauseSession) });
const MovesAnswer = Schema.Struct({ moves: Schema.Boolean });
const RolesAnswer = Schema.Struct({ roles: Schema.Array(RoleHarnesses) });
const TakenAnswer = Schema.Struct({
  inQueue: Schema.Boolean,
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.String,
});
const ErrorBody = Schema.Struct({ error: Schema.String });

const decodeError = HttpClientResponse.schemaBodyJson(ErrorBody);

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
    // auth gives the account notification of the session to the Go host, and holds until the host handled it.
    readonly auth: (
      session: number,
      status: { readonly kind: string; readonly label: string; readonly detail: string },
    ) => Effect.Effect<void, GoSocketError>;
    // drainChanged tells the Go host that the count of the drain changed.
    readonly drainChanged: Effect.Effect<void, GoSocketError>;
    // slotStart holds until the network has no pause, and tells if the session waits at the CI rank.
    readonly slotStart: (session: number) => Effect.Effect<typeof SlotStarted.Type, GoSocketError>;
    // slotInputs gives the state of the Go roles that one try to take a slot reads. It also gives the session the current
    // binding of its task, Workstream or Role.
    readonly slotInputs: (
      session: number,
      ci: boolean,
    ) => Effect.Effect<typeof SlotInputs.Type, GoSocketError>;
    // slotWait shows the reason of the wait of the session in its queue reason, or clears it with null. pauses tells that
    // the list of pauses changes with the reason.
    readonly slotWait: (
      session: number,
      wait: typeof SlotWait.Type | null,
      pauses: boolean,
    ) => Effect.Effect<void, GoSocketError>;
    // slotTaken tells the Go roles that the session holds the slot. inQueue is false when the task left the queue.
    readonly slotTaken: (
      session: number,
      binding: number,
    ) => Effect.Effect<typeof TakenAnswer.Type, GoSocketError>;
    // publishNode tells the clients that the row of the session changed.
    readonly publishNode: (session: number) => Effect.Effect<void, GoSocketError>;
    readonly openInputs: (session: number) => Effect.Effect<typeof OpenInputs.Type, GoSocketError>;
    // leadEvent adds a Lead event of the kind to the Workstream.
    readonly leadEvent: (event: {
      readonly workstreamRepository: string;
      readonly workstream: number;
      readonly repository: string;
      readonly issue: number;
      readonly kind: string;
      readonly text: string;
      readonly links: ReadonlyArray<typeof ChatLink.Type>;
    }) => Effect.Effect<void, GoSocketError>;
    // leadEventId adds a Lead event of the kind to the Workstream at the time, and gives its id.
    readonly leadEventId: (event: {
      readonly workstreamRepository: string;
      readonly workstream: number;
      readonly repository: string;
      readonly issue: number;
      readonly kind: string;
      readonly text: string;
      readonly at: string;
      readonly links: ReadonlyArray<typeof ChatLink.Type>;
    }) => Effect.Effect<number, GoSocketError>;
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
    const readStarted = read(SlotStarted);
    const readInputs = read(SlotInputs);
    const readTaken = read(TakenAnswer);
    const readOpenInputs = read(OpenInputs);
    const readLeadEvent = read(Schema.Struct({ id: Schema.Int }));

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
      drainChanged: post("/internal/drain/changed", {}).pipe(Effect.asVoid),
      slotStart: (session) => readStarted(`/internal/sessions/${session}/slot-start`, {}),
      slotInputs: (session, ci) => readInputs(`/internal/sessions/${session}/slot-inputs`, { ci }),
      slotWait: (session, wait, pauses) =>
        post(`/internal/sessions/${session}/slot-wait`, { wait, pauses }).pipe(Effect.asVoid),
      slotTaken: (session, binding) =>
        readTaken(`/internal/sessions/${session}/slot-taken`, { binding }),
      publishNode: (session) => post(`/internal/sessions/${session}/node`, {}).pipe(Effect.asVoid),
      openInputs: (session) => readOpenInputs(`/internal/sessions/${session}/open-inputs`, {}),
      leadEvent: (event) => post("/internal/lead-events", event).pipe(Effect.asVoid),
      leadEventId: (event) =>
        readLeadEvent("/internal/lead-events/id", event).pipe(Effect.map((answer) => answer.id)),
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
