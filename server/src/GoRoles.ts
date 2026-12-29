import { BunHttpClient } from "@effect/platform-bun";
import { Config, Context, DateTime, Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { AccessKey } from "./api/Access.ts";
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

const Keys = Schema.Struct({ keys: Schema.Array(AccessKey), now: Schema.DateTimeUtcFromString });
const decodeKeys = HttpClientResponse.schemaBodyJson(Keys);
const decodeChecked = HttpClientResponse.schemaBodyJson(Checked);
const decodeError = HttpClientResponse.schemaBodyJson(ErrorBody);

const failed = <E>(cause: E) => new GoSocketError({ message: String(cause) });

// The Go program keeps the checks of config.toml and the access keys of the Roles.
export class GoRoles extends Context.Service<
  GoRoles,
  {
    // check runs the checks of config.toml on roles, and checks that the program of the Harness of each Role in changed
    // is on the PATH of the agents. It gives the reason of a refusal, or an empty text.
    readonly check: (
      roles: ReadonlyArray<typeof NamedBinding.Type>,
      changed: ReadonlyArray<string>,
    ) => Effect.Effect<string, GoSocketError>;
    // accessKeys gives the access key of each Role binding and of each setting of a task or a Workstream, and the time of
    // the Go program that the retry of a failed key counts from.
    readonly accessKeys: Effect.Effect<
      { readonly keys: ReadonlyArray<typeof AccessKey.Type>; readonly now: DateTime.Utc },
      GoSocketError
    >;
    // accessSync tells the Go program to add the Inbox item of each failed access key, and to dismiss the item of each key
    // that passed or that nothing uses.
    readonly accessSync: Effect.Effect<void, GoSocketError>;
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
      accessKeys: post("/internal/access/keys", {}).pipe(
        Effect.flatMap((response) => decodeKeys(response).pipe(Effect.mapError(failed))),
      ),
      accessSync: post("/internal/access/sync", {}).pipe(Effect.asVoid),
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
