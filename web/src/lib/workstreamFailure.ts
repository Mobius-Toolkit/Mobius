import { Effect } from "effect";
import type { HttpClientError } from "effect/http";
import { failureOf, unavailable, unreadable } from "./apiFailure";

type Refusal = { readonly error: string };

// The handlers of the failures of a request to a route of the Workstreams. A refusal of the server becomes the Message
// that the screen gives. The 401 of the Go host becomes the login Message, or the failed Message when the screen has
// no login.
export const workstreamFailures = <Login = never, Failed = never>(
  login: (() => Login) | undefined,
  failed: (error: string) => Failed,
  database: string,
) => ({
  BadRequest: (error: Refusal) => Effect.succeed(failed(error.error)),
  WorkstreamConflict: (error: Refusal) => Effect.succeed(failed(error.error)),
  DatabaseError: () => Effect.succeed(failed(database)),
  HttpClientError: (error: HttpClientError.HttpClientError) =>
    failureOf(error).pipe(
      Effect.map(({ status, error: text }) =>
        status === 401 && login ? login() : failed(text || unavailable(status)),
      ),
    ),
  SchemaError: () => Effect.succeed(failed(unreadable)),
});
