import { BunHttpClient } from "@effect/platform-bun";
import { Config, Context, Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { GoSocketError } from "./GoSocket.ts";

export const Binding = Schema.Struct({
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  context: Schema.Int,
  max: Schema.Int,
});

export const NamedBinding = Schema.Struct({ role: Schema.String, ...Binding.fields });

const Checked = Schema.Struct({ refused: Schema.String });
const ErrorBody = Schema.Struct({ error: Schema.String });

const decodeChecked = HttpClientResponse.schemaBodyJson(Checked);
const decodeError = HttpClientResponse.schemaBodyJson(ErrorBody);

const failed = <E>(cause: E) => new GoSocketError({ message: String(cause) });

// The Go program keeps the checks of config.toml and the access check of a binding.
export class GoRoles extends Context.Service<
  GoRoles,
  {
    // check runs the checks of config.toml on roles, and checks that the program of the Harness of each Role in changed
    // is on the PATH of the agents. It gives the reason of a refusal, or an empty text.
    readonly check: (
      roles: ReadonlyArray<typeof NamedBinding.Type>,
      changed: ReadonlyArray<string>,
    ) => Effect.Effect<string, GoSocketError>;
    // access runs the access check of next when its key differs from the key of current. It gives the reason of a
    // refusal, or an empty text.
    readonly access: (
      current: typeof Binding.Type,
      next: typeof Binding.Type,
    ) => Effect.Effect<string, GoSocketError>;
    // applied wakes the sessions of the Go program that wait for a check slot.
    readonly applied: Effect.Effect<void, GoSocketError>;
  }
>()("mobius/server/GoRoles") {
  static readonly make = Effect.gen(function* () {
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.mapRequest(HttpClientRequest.prependUrl("http://go")),
    );

    const post = Effect.fn("GoRoles.post")(function* (path: string, payload: Schema.Json) {
      const request = yield* HttpClientRequest.post(path).pipe(
        HttpClientRequest.bodyJson(payload),
        Effect.mapError(failed),
      );
      const response = yield* client.execute(request).pipe(Effect.mapError(failed));
      if (response.status >= 200 && response.status < 300) {
        return response;
      }
      const message = yield* decodeError(response).pipe(
        Effect.map((body) => body.error),
        Effect.catch(() => Effect.succeed(`HTTP ${response.status}`)),
      );
      return yield* new GoSocketError({ message });
    });

    return GoRoles.of({
      check: (roles, changed) =>
        post("/internal/roles/check", { roles: [...roles], changed: [...changed] }).pipe(
          Effect.flatMap((response) => decodeChecked(response).pipe(Effect.mapError(failed))),
          Effect.map((answer) => answer.refused),
        ),
      access: (current, next) =>
        post("/internal/roles/access", { current, next }).pipe(
          Effect.flatMap((response) => decodeChecked(response).pipe(Effect.mapError(failed))),
          Effect.map((answer) => answer.refused),
        ),
      applied: post("/internal/roles/applied", {}).pipe(Effect.asVoid),
    });
  });

  static readonly layer = Layer.unwrap(
    Effect.gen(function* () {
      const socket = yield* Config.String("MOBIUS_GO_SOCKET");
      return Layer.effect(GoRoles, GoRoles.make).pipe(
        Layer.provide(BunHttpClient.layerOptions({ unix: socket })),
      );
    }),
  );
}
