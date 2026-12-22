import { Effect, Option, Schema } from "effect";
import type { SqlError } from "effect/sql";
import { DatabaseError } from "../api/DatabaseError.ts";
import { McpPair } from "../api/McpServers.ts";

export const ServerRow = Schema.Struct({
  id: Schema.Int,
  organization: Schema.String,
  name: Schema.String,
  kind: Schema.Literals(["http", "stdio"]),
  url: Schema.String,
  headers: Schema.fromJsonString(Schema.Array(McpPair)),
  command: Schema.String,
  args: Schema.fromJsonString(Schema.Array(Schema.String)),
  env: Schema.fromJsonString(Schema.Array(McpPair)),
});

export type Server = typeof ServerRow.Type;

export const OAuthRow = Schema.Struct({
  server: Schema.Int,
  client_id: Schema.String,
  client_secret: Schema.String,
  issuer: Schema.String,
  token_endpoint: Schema.String,
  resource: Schema.String,
  scope: Schema.String,
  state: Schema.String,
  code_verifier: Schema.String,
  flow_started_at: Schema.NullOr(Schema.String),
  access_token: Schema.String,
  refresh_token: Schema.String,
  expires_at: Schema.NullOr(Schema.String),
  failure: Schema.String,
});

export type OAuth = typeof OAuthRow.Type;

export interface OAuthState {
  readonly oauth: "none" | "connected" | "reconnect";
  readonly oauthReason: string;
}

export const oauthState = (row: OAuth | undefined): OAuthState => {
  if (row === undefined) {
    return { oauth: "none", oauthReason: "" };
  }
  if (row.failure !== "") {
    return { oauth: "reconnect", oauthReason: row.failure };
  }
  return { oauth: row.access_token === "" ? "none" : "connected", oauthReason: "" };
};

export const hasAuthorizationHeader = (headers: ReadonlyArray<typeof McpPair.Type>) =>
  headers.some((pair) => pair.name.toLowerCase() === "authorization");

export const toDatabaseError = {
  SqlError: (cause: SqlError.SqlError) => Effect.fail(new DatabaseError({ cause })),
  SchemaError: (cause: Schema.SchemaError) => Effect.fail(new DatabaseError({ cause })),
};

// The row exists because an earlier query of the same transaction found it.
export const required = <A, E, R>(row: Effect.Effect<Option.Option<A>, E, R>) =>
  row.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(new DatabaseError({ cause: "The row is missing." })),
        onSome: Effect.succeed,
      }),
    ),
  );
