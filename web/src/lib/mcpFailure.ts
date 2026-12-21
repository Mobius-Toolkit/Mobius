import { Effect } from "effect";
import type { HttpClientError } from "effect/http";
import { failureOf, unavailable, unreadable } from "./apiFailure";

type Refusal = { readonly error: string };

// The handlers of the failures of a request to a route of the MCP servers. A refusal of the server and the 401 of the
// Go host become the Messages that the screen gives, and no failure stays.
export const mcpFailures = <Login, Failed>(
  login: () => Login,
  failed: (error: string) => Failed,
  database: string,
) => ({
  BadRequest: (error: Refusal) => Effect.succeed(failed(error.error)),
  McpNotFound: (error: Refusal) => Effect.succeed(failed(error.error)),
  McpNameTaken: (error: Refusal) => Effect.succeed(failed(error.error)),
  McpRefused: (error: Refusal) => Effect.succeed(failed(error.error)),
  DatabaseError: () => Effect.succeed(failed(database)),
  HttpClientError: (error: HttpClientError.HttpClientError) =>
    failureOf(error).pipe(
      Effect.map(({ status, error: text }) =>
        status === 401 ? login() : failed(text || unavailable(status)),
      ),
    ),
  SchemaError: () => Effect.succeed(failed(unreadable)),
});
