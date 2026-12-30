import { BunHttpClient } from "@effect/platform-bun";
import { Config, Context, Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { GoSocketError } from "./GoSocket.ts";

// The session that the binding is for. issue is 0 for a session with no task issue.
export type BindingSpec = {
  readonly role: string;
  readonly repository: string;
  readonly workstreamRepository: string;
  readonly workstream: number;
  readonly issue: number;
};

export type BindingSetting = {
  readonly harness: string;
  readonly model: string;
  readonly effort: string;
};

export type CurrentBinding = {
  readonly harness: string;
  readonly model: string;
  readonly effort: string;
  readonly context: number;
  readonly max: number;
};

const Checked = Schema.Struct({ refused: Schema.String });
const Known = Schema.Struct({ known: Schema.Boolean });
const ErrorBody = Schema.Struct({ error: Schema.String });

const decodeChecked = HttpClientResponse.schemaBodyJson(Checked);
const decodeKnown = HttpClientResponse.schemaBodyJson(Known);
const decodeError = HttpClientResponse.schemaBodyJson(ErrorBody);

const bindingOf = ({ harness, model, effort, context, max }: CurrentBinding) => ({
  harness,
  model,
  effort,
  context,
  max,
});

const failed = <E>(cause: E) => new GoSocketError({ message: String(cause) });

// The Go roles keep the checks of a setting and the list of the repositories of the Mobius App.
export class GoIssueBindings extends Context.Service<
  GoIssueBindings,
  {
    // store checks the setting for the session of spec and stores it, in one hold of the lock of the Role writes. current
    // is the binding of the session before the setting. It gives the reason that the Roles page would refuse the
    // setting, or an empty text.
    readonly store: (
      spec: BindingSpec,
      setting: BindingSetting,
      current: CurrentBinding,
      next: CurrentBinding,
    ) => Effect.Effect<string, GoSocketError>;
    // knowsRepository tells if the Mobius App has access to the repository.
    readonly knowsRepository: (repository: string) => Effect.Effect<boolean, GoSocketError>;
  }
>()("mobius/server/GoIssueBindings") {
  static readonly make = Effect.gen(function* () {
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.mapRequest(HttpClientRequest.prependUrl("http://go")),
    );

    const post = Effect.fn("GoIssueBindings.post")(function* (path: string, payload: Schema.Json) {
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

    return GoIssueBindings.of({
      store: (spec, setting, current, next) =>
        post("/internal/issue-bindings/store", {
          ...spec,
          ...setting,
          current: bindingOf(current),
          next: bindingOf(next),
        }).pipe(
          Effect.flatMap((response) => decodeChecked(response).pipe(Effect.mapError(failed))),
          Effect.map((answer) => answer.refused),
        ),
      knowsRepository: (repository) =>
        post("/internal/repositories/known", { repository }).pipe(
          Effect.flatMap((response) => decodeKnown(response).pipe(Effect.mapError(failed))),
          Effect.map((answer) => answer.known),
        ),
    });
  });

  static readonly layer = Layer.unwrap(
    Effect.gen(function* () {
      const socket = yield* Config.String("MOBIUS_GO_SOCKET");
      return Layer.effect(GoIssueBindings, GoIssueBindings.make).pipe(
        Layer.provide(BunHttpClient.layerOptions({ unix: socket })),
      );
    }),
  );
}
