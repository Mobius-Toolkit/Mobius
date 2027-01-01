import { BunHttpClient } from "@effect/platform-bun";
import { Config, Context, Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { CuratorSettings } from "./api/Curators.ts";
import { AddToCreate } from "./api/IssueCreate.ts";
import { OpenBinding, OpenSpec } from "./api/SessionOpen.ts";
import { GoSocketError } from "./GoSocket.ts";

const Registered = Schema.Struct({ dir: Schema.String, settings: CuratorSettings });
const Prepared = Schema.Struct({
  sections: Schema.String,
  roles: Schema.String,
  maintenance: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
});
const ErrorBody = Schema.Struct({ error: Schema.String });

const decodeError = HttpClientResponse.schemaBodyJson(ErrorBody);
const decodeRegistered = HttpClientResponse.schemaBodyJson(Registered);
const decodeIssueRequest = HttpClientResponse.schemaBodyJson(AddToCreate);
const decodePrepared = HttpClientResponse.schemaBodyJson(Prepared);

// The steps of a Curator that the Go host still owns: the roles read the session of a Curator, the worktree, the sections
// of the repository and the role files come from Go, and so does the chat message of the result.
export class GoCurators extends Context.Service<
  GoCurators,
  {
    // register gives the Go host the session row of a Curator, so the Go routes of the session find it. level is the
    // level of the binding. It gives the worktree directory of the session and the limits and the texts of Go.
    readonly register: (request: {
      readonly session: number;
      readonly spec: typeof OpenSpec.Type;
      readonly binding: typeof OpenBinding.Type;
      readonly level: string;
    }) => Effect.Effect<typeof Registered.Type, GoSocketError>;
    // prepare adds the worktree of the session at the default branch of the repository, and gives the sections of the
    // repository, the section of the role files that it writes to the scratch directory, and the maintenance Workstream.
    readonly prepare: (request: {
      readonly session: number;
      readonly repository: string;
    }) => Effect.Effect<typeof Prepared.Type, GoSocketError>;
    // issueRequest resolves the blockers of an issue of a Curator and gives the request of its create handler, with the
    // mark of the Curator.
    readonly issueRequest: (request: {
      readonly repository: string;
      readonly maintenanceRepository: string;
      readonly maintenanceNumber: number;
      readonly title: string;
      readonly body: string;
      readonly blockedBy: ReadonlyArray<number>;
    }) => Effect.Effect<typeof AddToCreate.Type, GoSocketError>;
    // issueSend sends the create change of the issue row to GitHub, while Go holds the mutex of the issue.
    readonly issueSend: (request: {
      readonly repository: string;
      readonly issue: number;
      readonly change: number;
    }) => Effect.Effect<void, GoSocketError>;
    // deliver gives the text to the Coordinator chat of the organization as a Curator message.
    readonly deliver: (request: {
      readonly organization: string;
      readonly text: string;
    }) => Effect.Effect<void, GoSocketError>;
  }
>()("mobius/server/GoCurators") {
  static readonly make = Effect.gen(function* () {
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.mapRequest(HttpClientRequest.prependUrl("http://go")),
    );

    const post = Effect.fn("GoCurators.post")(function* (path: string, payload: Schema.Json) {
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

    return GoCurators.of({
      register: (request) =>
        post("/internal/curators/register", request).pipe(
          Effect.flatMap((response) =>
            decodeRegistered(response).pipe(
              Effect.mapError((cause) => new GoSocketError({ message: String(cause) })),
            ),
          ),
        ),
      prepare: (request) =>
        post("/internal/curators/prepare", request).pipe(
          Effect.flatMap((response) =>
            decodePrepared(response).pipe(
              Effect.mapError((cause) => new GoSocketError({ message: String(cause) })),
            ),
          ),
        ),
      issueRequest: (request) =>
        post("/internal/curators/issue-request", request).pipe(
          Effect.flatMap((response) =>
            decodeIssueRequest(response).pipe(
              Effect.mapError((cause) => new GoSocketError({ message: String(cause) })),
            ),
          ),
        ),
      issueSend: (request) => post("/internal/curators/issue-send", request).pipe(Effect.asVoid),
      deliver: (request) => post("/internal/curators/deliver", request).pipe(Effect.asVoid),
    });
  });

  static readonly layer = Layer.unwrap(
    Effect.gen(function* () {
      const socket = yield* Config.String("MOBIUS_GO_SOCKET");
      return Layer.effect(GoCurators, GoCurators.make).pipe(
        Layer.provide(BunHttpClient.layerOptions({ unix: socket })),
      );
    }),
  );
}
