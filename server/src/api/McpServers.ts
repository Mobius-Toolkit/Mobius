import { Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { BadRequestBody, QueryErrors } from "./Usage.ts";
import { Envelope, errorBody } from "./Wire.ts";

export class McpNotFound extends Schema.TaggedError<McpNotFound>()("McpNotFound", {
  error: Schema.String,
}) {}
export const McpNotFoundBody = errorBody("McpNotFound", McpNotFound, 404);

export class McpNameTaken extends Schema.TaggedError<McpNameTaken>()("McpNameTaken", {
  error: Schema.String,
}) {}
export const McpNameTakenBody = errorBody("McpNameTaken", McpNameTaken, 409);

export class McpRefused extends Schema.TaggedError<McpRefused>()("McpRefused", {
  error: Schema.String,
}) {}
export const McpRefusedBody = errorBody("McpRefused", McpRefused, 422);

export const McpPairName = Schema.Struct({ name: Schema.String });

export const McpServer = Schema.Struct({
  id: Schema.Int,
  name: Schema.String,
  kind: Schema.Literals(["http", "stdio"]),
  url: Schema.String,
  headers: Schema.Array(McpPairName),
  command: Schema.String,
  args: Schema.Array(Schema.String),
  env: Schema.Array(McpPairName),
  oauth: Schema.Literals(["none", "connected", "reconnect"]),
  oauthReason: Schema.String,
});

export const McpPair = Schema.Struct({ name: Schema.String, value: Schema.String });

const text = Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("")));
const pairs = Schema.Array(McpPair).pipe(Schema.withDecodingDefaultKey(Effect.succeed([])));
const strings = Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed([])));

// A field that the body leaves out is empty.
export const McpServerBody = Schema.Struct({
  name: text,
  kind: text,
  url: text,
  headers: pairs,
  command: text,
  args: strings,
  env: pairs,
});

export const McpOAuthStart = Schema.Struct({ url: Schema.String });

export const McpOAuthClientDocument = Schema.Struct({
  client_id: Schema.String,
  client_name: Schema.String,
  redirect_uris: Schema.Array(Schema.String),
  grant_types: Schema.Array(Schema.String),
  response_types: Schema.Array(Schema.String),
  token_endpoint_auth_method: Schema.String,
});

const ActionEnvelope = <S extends Schema.Top>(data: S) =>
  Schema.Struct({ data, record: Schema.String });

const RecordBody = Schema.Struct({ record: Schema.String });

const ServerPath = {
  organization: Schema.String,
  id: Schema.NumberFromString.pipe(Schema.decodeTo(Schema.Int)),
};

const errors = [BadRequestBody, McpNotFoundBody, McpNameTakenBody, McpRefusedBody, DatabaseError];

export const OperatorServer = Schema.Struct({
  name: Schema.String,
  kind: Schema.Literals(["http", "stdio"]),
  url: Schema.String,
  headers: Schema.Array(McpPair),
  command: Schema.String,
  args: Schema.Array(Schema.String),
  env: Schema.Array(McpPair),
});

export class McpServersApiGroup extends HttpApiGroup.make("mcpServers")
  .add(
    HttpApiEndpoint.get("listMcpServers", "/api/organizations/:organization/mcp-servers", {
      params: { organization: Schema.String },
      success: Envelope(Schema.Array(McpServer)),
      error: errors,
    }),
    HttpApiEndpoint.post("addMcpServer", "/api/organizations/:organization/mcp-servers", {
      params: { organization: Schema.String },
      payload: McpServerBody,
      success: ActionEnvelope(McpServer).pipe(HttpApiSchema.status(201)),
      error: errors,
    }),
    HttpApiEndpoint.put("changeMcpServer", "/api/organizations/:organization/mcp-servers/:id", {
      params: ServerPath,
      payload: McpServerBody,
      success: ActionEnvelope(McpServer),
      error: errors,
    }),
    HttpApiEndpoint.delete("deleteMcpServer", "/api/organizations/:organization/mcp-servers/:id", {
      params: ServerPath,
      success: RecordBody,
      error: errors,
    }),
    HttpApiEndpoint.post(
      "startMcpOAuth",
      "/api/organizations/:organization/mcp-servers/:id/oauth",
      {
        params: ServerPath,
        payload: Schema.Struct({
          clientId: text,
          clientSecret: text,
        }),
        success: Envelope(McpOAuthStart),
        error: errors,
      },
    ),
    HttpApiEndpoint.delete(
      "disconnectMcpOAuth",
      "/api/organizations/:organization/mcp-servers/:id/oauth",
      { params: ServerPath, success: RecordBody, error: errors },
    ),
    HttpApiEndpoint.put(
      "setWorkstreamMcpServers",
      "/api/workstreams/:owner/:name/:number/mcp-servers",
      {
        params: {
          owner: Schema.String,
          name: Schema.String,
          number: Schema.NumberFromString.pipe(Schema.decodeTo(Schema.Int)),
        },
        payload: Schema.Struct({
          ids: Schema.Array(Schema.Int).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
        }),
        success: RecordBody,
        error: errors,
      },
    ),
    HttpApiEndpoint.get("mcpOAuthCallback", "/api/mcp-oauth/callback", {
      query: {
        code: Schema.optional(Schema.String),
        state: Schema.optional(Schema.String),
        iss: Schema.optional(Schema.String),
        error: Schema.optional(Schema.String),
      },
      success: HttpApiSchema.Empty(303),
      error: [BadRequestBody, DatabaseError],
    }),
    HttpApiEndpoint.get("mcpOAuthClient", "/api/mcp-oauth/client", {
      success: McpOAuthClientDocument,
      error: [McpNotFoundBody],
    }),
  )
  .middleware(QueryErrors) {}

// The Go host calls this route to get the servers of an Operator. The proxy of the host sends no public request to it.
export class OperatorServersApiGroup extends HttpApiGroup.make("operatorServers").add(
  HttpApiEndpoint.post("operatorMcpServers", "/internal/operator-mcp-servers", {
    payload: Schema.Struct({ repository: Schema.String, workstream: Schema.Int }),
    success: Schema.Struct({ servers: Schema.Array(OperatorServer) }),
    error: [McpRefusedBody, DatabaseError],
  }),
) {}
