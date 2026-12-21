import { createHash, randomBytes } from "node:crypto";
import {
  Clock,
  Config,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  Schema,
  Semaphore,
} from "effect";
import {
  HttpBody,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  UrlParams,
} from "effect/http";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { McpNotFound, McpRefused } from "./api/McpServers.ts";
import { GoSocket } from "./GoSocket.ts";
import { serverRecord } from "./McpServers.ts";
import type { OwnerRecord } from "./McpServers.ts";
import {
  hasAuthorizationHeader,
  OAuthRow,
  ServerRow,
  required,
  toDatabaseError,
} from "./mcp/Rows.ts";
import type { OAuth, Server } from "./mcp/Rows.ts";

const callbackPath = "/api/mcp-oauth/callback";
const clientPath = "/api/mcp-oauth/client";
const flowLife = Duration.minutes(10);
const requestTimeout = Duration.seconds(30);
// A start uses the token that an earlier start refreshed within this time.
const tokenReuse = Duration.minutes(1);

const refusedReason = "The authorization server refused the refresh token.";
const expiredReason =
  "The access token expired, and the authorization server gave no refresh token.";

// The flow of an authorization server answer fails. server is the id of the server of the flow.
export class McpFlowFailed extends Schema.TaggedError<McpFlowFailed>()("McpFlowFailed", {
  server: Schema.Int,
  error: Schema.String,
}) {}

class RefreshRefused extends Schema.TaggedError<RefreshRefused>()("RefreshRefused", {}) {}

class RefreshFailed extends Schema.TaggedError<RefreshFailed>()("RefreshFailed", {
  reason: Schema.String,
}) {}

const ProtectedResource = Schema.Struct({
  resource: Schema.String,
  authorization_servers: Schema.optional(Schema.Array(Schema.String)),
  scopes_supported: Schema.optional(Schema.Array(Schema.String)),
});

const AuthorizationServer = Schema.Struct({
  issuer: Schema.String,
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
  registration_endpoint: Schema.optional(Schema.String),
  scopes_supported: Schema.optional(Schema.Array(Schema.String)),
  code_challenge_methods_supported: Schema.optional(Schema.Array(Schema.String)),
  client_id_metadata_document_supported: Schema.optional(Schema.Boolean),
  authorization_response_iss_parameter_supported: Schema.optional(Schema.Boolean),
});

const Registration = Schema.Struct({
  client_id: Schema.String,
  client_secret: Schema.optional(Schema.String),
  client_id_issued_at: Schema.optional(Schema.Number),
  client_secret_expires_at: Schema.optional(Schema.Number),
});

const TokenAnswer = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optional(Schema.String),
  expires_in: Schema.optional(Schema.Union([Schema.Number, Schema.NumberFromString])),
});

const base64Url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

const canonicalResource = (address: string) => {
  const resource = URL.parse(address);
  if (resource === null) {
    return address;
  }
  resource.hash = "";
  return resource.href;
};

const withPath = (address: URL, pathname: string) => {
  const copy = new URL(address);
  copy.pathname = pathname;
  return copy.href;
};

// A Bearer challenge gives the resource_metadata URL and the scopes.
const readChallenges = (headers: string) => {
  let metadataURL = "";
  let scopes: ReadonlyArray<string> | undefined;
  for (const challenge of headers.split(/,\s*(?=[A-Za-z][A-Za-z0-9._~+/-]*\s+[A-Za-z0-9_-]+=)/)) {
    const match = /^\s*(\S+)\s*(.*)$/s.exec(challenge);
    const params = new Map<string, string>();
    for (const [, key, quoted, plain] of (match?.[2] ?? "").matchAll(
      /([A-Za-z0-9_-]+)=(?:"([^"]*)"|([^\s,]+))/g,
    )) {
      params.set((key ?? "").toLowerCase(), quoted ?? plain ?? "");
    }
    if (metadataURL === "") {
      metadataURL = params.get("resource_metadata") ?? "";
    }
    if (match?.[1]?.toLowerCase() === "bearer" && scopes === undefined) {
      scopes = (params.get("scope") ?? "").split(/\s+/).filter((scope) => scope !== "");
    }
  }
  return { metadataURL, scopes: scopes ?? [] };
};

const expiryOf = (seconds: number | undefined) =>
  Effect.gen(function* () {
    if (seconds === undefined || seconds <= 0) {
      return null;
    }
    const current = yield* DateTime.now;
    return DateTime.formatIso(DateTime.add(current, { seconds }));
  });

const needsConnect = (name: string, reason: string) =>
  new McpRefused({ error: `the MCP server ${name} needs a new Connect: ${reason}` });

const registrationFailed = () =>
  new McpRefused({ error: "The registration of Mobius at the authorization server failed." });

export class McpOAuth extends Context.Service<
  McpOAuth,
  {
    readonly clientDocument: Effect.Effect<
      {
        client_id: string;
        client_name: string;
        redirect_uris: ReadonlyArray<string>;
        grant_types: ReadonlyArray<string>;
        response_types: ReadonlyArray<string>;
        token_endpoint_auth_method: string;
      },
      McpNotFound
    >;
    readonly start: (
      organization: string,
      id: number,
      clientId: string,
      clientSecret: string,
    ) => Effect.Effect<string, McpNotFound | McpRefused | DatabaseError>;
    readonly finish: (
      code: string,
      state: string,
      iss: string,
      authorizationError: string,
    ) => Effect.Effect<{ server: number; record: OwnerRecord }, McpFlowFailed>;
    readonly disconnect: (
      organization: string,
      id: number,
    ) => Effect.Effect<OwnerRecord, McpNotFound | DatabaseError>;
    // Each http server that has an OAuth token gets the header Authorization after its other headers.
    readonly withTokens: (
      servers: ReadonlyArray<Server>,
    ) => Effect.Effect<ReadonlyArray<Server>, McpRefused | DatabaseError>;
  }
>()("mobius/server/McpOAuth") {
  static readonly layer = Layer.effect(
    McpOAuth,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const goSocket = yield* GoSocket;
      const http = yield* HttpClient.HttpClient;
      const uiURL = yield* Config.String("MOBIUS_UI_URL").pipe(Config.withDefault(""));
      const refreshes = new Map<number, { lock: Semaphore.Semaphore; at: number | undefined }>();

      const findServer = SqlSchema.findOneOption({
        Request: Schema.Struct({ id: Schema.Int, organization: Schema.String }),
        Result: ServerRow,
        execute: ({ id, organization }) =>
          sql`SELECT * FROM mcp_servers WHERE id = ${id} AND organization = ${organization}`,
      });

      const serverOfId = SqlSchema.findOneOption({
        Request: Schema.Int,
        Result: ServerRow,
        execute: (id) => sql`SELECT * FROM mcp_servers WHERE id = ${id}`,
      });

      const findState = SqlSchema.findOneOption({
        Request: Schema.Int,
        Result: OAuthRow,
        execute: (id) => sql`SELECT * FROM mcp_server_oauth WHERE server = ${id}`,
      });

      const findByState = SqlSchema.findOneOption({
        Request: Schema.String,
        Result: OAuthRow,
        execute: (state) =>
          sql`SELECT * FROM mcp_server_oauth WHERE state = ${state} AND state <> ''`,
      });

      const startFlow = SqlSchema.void({
        Request: Schema.Struct({
          server: Schema.Int,
          client_id: Schema.String,
          client_secret: Schema.String,
          issuer: Schema.String,
          token_endpoint: Schema.String,
          resource: Schema.String,
          scope: Schema.String,
          state: Schema.String,
          code_verifier: Schema.String,
          now: Schema.String,
        }),
        execute: (row) => sql`
          INSERT INTO mcp_server_oauth (
            server, client_id, client_secret, issuer, token_endpoint, resource, scope, state, code_verifier,
            flow_started_at, access_token, refresh_token, expires_at, failure, updated_at
          ) VALUES (
            ${row.server}, ${row.client_id}, ${row.client_secret}, ${row.issuer}, ${row.token_endpoint},
            ${row.resource}, ${row.scope}, ${row.state}, ${row.code_verifier}, ${row.now}, '', '', NULL, '',
            ${row.now}
          )
          ON CONFLICT (server) DO UPDATE SET
            client_id = excluded.client_id, client_secret = excluded.client_secret, issuer = excluded.issuer,
            token_endpoint = excluded.token_endpoint, resource = excluded.resource, scope = excluded.scope,
            state = excluded.state, code_verifier = excluded.code_verifier,
            flow_started_at = excluded.flow_started_at, updated_at = excluded.updated_at`,
      });

      const clearTokens = SqlSchema.void({
        Request: Schema.Int,
        execute: (id) => sql`
          UPDATE mcp_server_oauth SET access_token = '', refresh_token = '', expires_at = NULL WHERE server = ${id}`,
      });

      const storeTokens = SqlSchema.void({
        Request: Schema.Struct({
          access_token: Schema.String,
          refresh_token: Schema.String,
          expires_at: Schema.NullOr(Schema.String),
          now: Schema.String,
          server: Schema.Int,
          state: Schema.String,
        }),
        execute: (row) => sql`
          UPDATE mcp_server_oauth
          SET access_token = ${row.access_token}, refresh_token = ${row.refresh_token},
            expires_at = ${row.expires_at}, state = '', code_verifier = '', flow_started_at = NULL,
            failure = '', updated_at = ${row.now}
          WHERE server = ${row.server} AND state = ${row.state}`,
      });

      const storeRefresh = SqlSchema.void({
        Request: Schema.Struct({
          access_token: Schema.String,
          refresh_token: Schema.String,
          expires_at: Schema.NullOr(Schema.String),
          now: Schema.String,
          server: Schema.Int,
          current_access_token: Schema.String,
          current_refresh_token: Schema.String,
        }),
        execute: (row) => sql`
          UPDATE mcp_server_oauth
          SET access_token = ${row.access_token}, refresh_token = ${row.refresh_token},
            expires_at = ${row.expires_at}, updated_at = ${row.now}
          WHERE server = ${row.server} AND access_token = ${row.current_access_token}
            AND refresh_token = ${row.current_refresh_token}`,
      });

      const failToken = SqlSchema.void({
        Request: Schema.Struct({
          failure: Schema.String,
          now: Schema.String,
          server: Schema.Int,
          access_token: Schema.String,
        }),
        execute: (row) => sql`
          UPDATE mcp_server_oauth SET failure = ${row.failure}, updated_at = ${row.now}
          WHERE server = ${row.server} AND access_token = ${row.access_token}`,
      });

      const failFlow = SqlSchema.void({
        Request: Schema.Struct({
          failure: Schema.String,
          now: Schema.String,
          server: Schema.Int,
          state: Schema.String,
        }),
        execute: (row) => sql`
          UPDATE mcp_server_oauth
          SET state = '', code_verifier = '', flow_started_at = NULL, failure = ${row.failure},
            updated_at = ${row.now}
          WHERE server = ${row.server} AND state = ${row.state}`,
      });

      const endFlow = SqlSchema.void({
        Request: Schema.Struct({ now: Schema.String, server: Schema.Int, state: Schema.String }),
        execute: (row) => sql`
          UPDATE mcp_server_oauth
          SET state = '', code_verifier = '', flow_started_at = NULL, updated_at = ${row.now}
          WHERE server = ${row.server} AND state = ${row.state}`,
      });

      const deleteState = SqlSchema.void({
        Request: Schema.Int,
        execute: (id) => sql`DELETE FROM mcp_server_oauth WHERE server = ${id}`,
      });

      const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

      const callback = `${uiURL}${callbackPath}`;

      const document = {
        client_id: `${uiURL}${clientPath}`,
        client_name: "Mobius",
        redirect_uris: [callback],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      };

      const clientDocument = Effect.suspend(() =>
        uiURL === ""
          ? Effect.fail(new McpNotFound({ error: "The config of Mobius has no ui_url." }))
          : Effect.succeed(document),
      );

      const getJson = <A, I>(schema: Schema.Codec<A, I>, address: string) =>
        http
          .get(address)
          .pipe(
            Effect.flatMap(HttpClientResponse.filterStatusOk),
            Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
            Effect.timeout(requestTimeout),
            Effect.option,
          );

      // The MCP server answers a request with no token with a Bearer challenge.
      const challenge = Effect.fn("McpOAuth.challenge")(function* (resource: string) {
        const request = HttpClientRequest.post(resource).pipe(
          HttpClientRequest.setHeader("Accept", "application/json, text/event-stream"),
          HttpClientRequest.bodyJsonUnsafe({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-11-25",
              capabilities: {},
              clientInfo: { name: "Mobius", version: "1" },
            },
          }),
        );
        const response = yield* http.execute(request).pipe(
          Effect.timeout(requestTimeout),
          Effect.mapError(() => new McpRefused({ error: "The MCP server did not answer." })),
        );
        if (response.status !== 401) {
          return yield* new McpRefused({
            error: `The MCP server did not ask for authorization. It answered with status ${response.status}.`,
          });
        }
        return readChallenges(response.headers["www-authenticate"] ?? "");
      });

      // The metadata comes from the URL of the challenge, then from the well-known URL with the path of the resource,
      // then from the well-known URL at the root.
      const protectedResource = Effect.fn("McpOAuth.protectedResource")(function* (
        challengeURL: string,
        resource: string,
      ) {
        const address = URL.parse(resource);
        if (address === null) {
          return yield* new McpRefused({ error: "The URL of the MCP server is not valid." });
        }
        const candidates = [
          {
            url: withPath(
              address,
              `/.well-known/oauth-protected-resource/${address.pathname.replace(/^\/+/, "")}`,
            ),
            resource,
          },
          {
            url: withPath(address, "/.well-known/oauth-protected-resource"),
            resource: `${address.origin}${address.search}`,
          },
        ];
        if (challengeURL !== "") {
          candidates.unshift({ url: challengeURL, resource });
        }
        for (const candidate of candidates) {
          const metadata = yield* getJson(ProtectedResource, candidate.url);
          if (Option.isSome(metadata) && metadata.value.resource === candidate.resource) {
            return metadata.value;
          }
        }
        return yield* new McpRefused({
          error: "The MCP server gives no Protected Resource Metadata.",
        });
      });

      const authorizationServer = Effect.fn("McpOAuth.authorizationServer")(function* (
        issuer: string,
      ) {
        const address = URL.parse(issuer);
        const path = address === null || address.pathname === "/" ? "" : address.pathname;
        const origin = address?.origin ?? issuer;
        const candidates =
          path === ""
            ? [
                `${origin}/.well-known/oauth-authorization-server`,
                `${origin}/.well-known/openid-configuration`,
              ]
            : [
                `${origin}/.well-known/oauth-authorization-server${path}`,
                `${origin}/.well-known/openid-configuration${path}`,
                `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`,
              ];
        for (const candidate of candidates) {
          const metadata = yield* getJson(AuthorizationServer, candidate);
          if (Option.isSome(metadata) && metadata.value.issuer === issuer) {
            return metadata.value;
          }
        }
        return yield* new McpRefused({
          error: `The authorization server ${issuer} gives no metadata.`,
        });
      });

      const register = Effect.fn("McpOAuth.register")(function* (endpoint: string) {
        const request = HttpClientRequest.post(endpoint).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            redirect_uris: document.redirect_uris,
            client_name: document.client_name,
            grant_types: document.grant_types,
            response_types: document.response_types,
            token_endpoint_auth_method: "none",
          }),
        );
        return yield* http
          .execute(request)
          .pipe(
            Effect.flatMap(HttpClientResponse.filterStatusOk),
            Effect.flatMap(HttpClientResponse.schemaBodyJson(Registration)),
            Effect.timeout(requestTimeout),
            Effect.mapError(registrationFailed),
          );
      });

      const tokenRequest = (
        endpoint: string,
        form: Record<string, string>,
        client: { id: string; secret: string },
        basic: boolean,
      ) => {
        const fields = basic
          ? form
          : {
              ...form,
              client_id: client.id,
              ...(client.secret === "" ? {} : { client_secret: client.secret }),
            };
        const request = HttpClientRequest.post(endpoint).pipe(
          HttpClientRequest.setHeader("Accept", "application/json"),
          HttpClientRequest.setBody(HttpBody.urlParams(UrlParams.fromInput(fields))),
          basic
            ? HttpClientRequest.basicAuth(
                encodeURIComponent(client.id),
                encodeURIComponent(client.secret),
              )
            : (self) => self,
        );
        return http.execute(request).pipe(Effect.timeout(requestTimeout));
      };

      const publishWorkstreams = goSocket.publishWorkstreams;

      const start = Effect.fn("McpOAuth.start")(function* (
        organization: string,
        id: number,
        givenId: string,
        givenSecret: string,
      ) {
        const found = yield* findServer({ id, organization });
        if (Option.isNone(found)) {
          return yield* new McpNotFound({ error: "the organization has no such MCP server" });
        }
        const server = found.value;
        if (server.kind !== "http") {
          return yield* new McpRefused({ error: "Only an http MCP server can use OAuth." });
        }
        if (uiURL === "") {
          return yield* new McpRefused({ error: "OAuth needs ui_url in the config of Mobius." });
        }
        if (!uiURL.startsWith("https://")) {
          return yield* new McpRefused({
            error: "OAuth needs a ui_url that starts with https://.",
          });
        }
        if (hasAuthorizationHeader(server.headers)) {
          return yield* new McpRefused({
            error: "The server has a header Authorization. Remove it to use OAuth.",
          });
        }

        const resource = canonicalResource(server.url);
        const { metadataURL, scopes: challengeScopes } = yield* challenge(resource);
        const metadata = yield* protectedResource(metadataURL, resource);
        const issuerURL = metadata.authorization_servers?.[0];
        if (issuerURL === undefined) {
          return yield* new McpRefused({ error: "The MCP server names no authorization server." });
        }
        const issuer = yield* authorizationServer(issuerURL);
        if (!(issuer.code_challenge_methods_supported ?? []).includes("S256")) {
          return yield* new McpRefused({
            error: "The authorization server does not support PKCE with S256.",
          });
        }
        let scopes =
          challengeScopes.length > 0 ? challengeScopes : (metadata.scopes_supported ?? []);
        if (
          (issuer.scopes_supported ?? []).includes("offline_access") &&
          !scopes.includes("offline_access")
        ) {
          scopes = [...scopes, "offline_access"];
        }

        const stored = Option.getOrUndefined(yield* findState(id));
        const hasTokens = stored !== undefined && stored.access_token !== "";
        const sameClient =
          hasTokens &&
          stored.issuer === issuer.issuer &&
          (givenId === "" || givenId === stored.client_id);

        let clientId = givenId;
        let clientSecret = givenSecret;
        if (givenId !== "") {
          // The Owner gave the client.
        } else if (sameClient) {
          clientId = stored.client_id;
          clientSecret = stored.client_secret;
        } else if (issuer.client_id_metadata_document_supported === true) {
          clientId = document.client_id;
        } else if (issuer.registration_endpoint !== undefined) {
          const registered = yield* register(issuer.registration_endpoint);
          clientId = registered.client_id;
          clientSecret = registered.client_secret ?? "";
        } else {
          return yield* new McpRefused({
            error:
              "The authorization server has no way to give Mobius a client ID. Enter a client ID.",
          });
        }

        const state = base64Url(randomBytes(16));
        const verifier = base64Url(randomBytes(32));
        const query = new URLSearchParams({
          response_type: "code",
          client_id: clientId,
          redirect_uri: callback,
          ...(scopes.length > 0 ? { scope: scopes.join(" ") } : {}),
          state,
          code_challenge: base64Url(createHash("sha256").update(verifier).digest()),
          code_challenge_method: "S256",
          resource: metadata.resource,
        });
        const separator = issuer.authorization_endpoint.includes("?") ? "&" : "?";
        const authorizationURL = `${issuer.authorization_endpoint}${separator}${query.toString()}`;
        const at = yield* now;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* startFlow({
              server: id,
              client_id: clientId,
              client_secret: clientSecret,
              issuer: issuer.issuer,
              token_endpoint: issuer.token_endpoint,
              resource: metadata.resource,
              scope: scopes.join(" "),
              state,
              code_verifier: verifier,
              now: at,
            });
            if (hasTokens && !sameClient) {
              yield* clearTokens(id);
            }
          }),
        );
        yield* publishWorkstreams;
        return authorizationURL;
      }, Effect.catchTags(toDatabaseError));

      const endFlowWith = Effect.fn("McpOAuth.endFlow")(function* (row: OAuth, reason: string) {
        const at = yield* now;
        yield* row.access_token !== ""
          ? endFlow({ now: at, server: row.server, state: row.state })
          : failFlow({ failure: reason, now: at, server: row.server, state: row.state });
        yield* publishWorkstreams;
        return yield* new McpFlowFailed({ server: row.server, error: reason });
      }, Effect.catchTags(toDatabaseError));

      const finishFlow = Effect.fn("McpOAuth.finishFlow")(function* (
        code: string,
        state: string,
        iss: string,
        authorizationError: string,
      ) {
        const found = yield* findByState(state);
        if (Option.isNone(found)) {
          return yield* new McpFlowFailed({
            server: 0,
            error: "No connection waits for this answer of the authorization server.",
          });
        }
        const row = found.value;
        const failFlowWith = (reason: string) => endFlowWith(row, reason);
        const started = DateTime.make(row.flow_started_at ?? "");
        if (Option.isNone(started)) {
          return yield* Effect.fail(new DatabaseError({ cause: "The flow has no start time." }));
        }
        const current = yield* DateTime.now;
        if (Duration.isGreaterThan(DateTime.distance(started.value, current), flowLife)) {
          return yield* failFlowWith(
            "The connection started more than 10 minutes ago. Connect again.",
          );
        }
        if (authorizationError !== "") {
          return yield* failFlowWith("The authorization server did not allow the connection.");
        }
        const issuer = yield* authorizationServer(row.issuer).pipe(
          Effect.catchTag("McpRefused", () =>
            failFlowWith("The authorization server gives no metadata. Connect again."),
          ),
        );
        if (
          iss !== row.issuer &&
          (iss !== "" || issuer.authorization_response_iss_parameter_supported === true)
        ) {
          return yield* failFlowWith("The answer of the authorization server has a wrong issuer.");
        }
        const form = {
          grant_type: "authorization_code",
          code,
          redirect_uri: callback,
          code_verifier: row.code_verifier,
          resource: row.resource,
        };
        const client = { id: row.client_id, secret: row.client_secret };
        const exchange = (basic: boolean) =>
          tokenRequest(row.token_endpoint, form, client, basic).pipe(
            Effect.flatMap(HttpClientResponse.filterStatusOk),
            Effect.flatMap(HttpClientResponse.schemaBodyJson(TokenAnswer)),
          );
        const answer = yield* (
          client.secret === ""
            ? exchange(false)
            : exchange(true).pipe(Effect.catch(() => exchange(false)))
        ).pipe(Effect.option);
        if (Option.isNone(answer) || answer.value.access_token === "") {
          return yield* failFlowWith("The authorization server did not give a token for the code.");
        }
        const token = answer.value;
        const stored = yield* now;
        const expires = yield* expiryOf(token.expires_in);
        yield* storeTokens({
          access_token: token.access_token,
          refresh_token: token.refresh_token ?? "",
          expires_at: expires,
          now: stored,
          server: row.server,
          state,
        });
        yield* publishWorkstreams;
        const server = yield* required(serverOfId(row.server));
        return {
          server: row.server,
          record: serverRecord("connected", server.name, server.organization),
        };
      }, Effect.catchTags(toDatabaseError));

      const finish = (code: string, state: string, iss: string, authorizationError: string) =>
        finishFlow(code, state, iss, authorizationError).pipe(
          Effect.catchTags({
            DatabaseError: (error) =>
              Effect.logWarning("The connection of an MCP server could not be stored").pipe(
                Effect.annotateLogs({ error: String(error.cause) }),
                Effect.andThen(
                  Effect.fail(
                    new McpFlowFailed({
                      server: 0,
                      error: "Mobius could not store the connection.",
                    }),
                  ),
                ),
              ),
          }),
        );

      const disconnect = Effect.fn("McpOAuth.disconnect")(function* (
        organization: string,
        id: number,
      ) {
        const found = yield* findServer({ id, organization });
        if (Option.isNone(found)) {
          return yield* new McpNotFound({ error: "the organization has no such MCP server" });
        }
        yield* deleteState(id);
        yield* publishWorkstreams;
        return serverRecord("disconnected", found.value.name, organization);
      }, Effect.catchTags(toDatabaseError));

      const failWith = Effect.fn("McpOAuth.failToken")(function* (
        name: string,
        row: OAuth,
        reason: string,
      ) {
        yield* failToken({
          failure: reason,
          now: yield* now,
          server: row.server,
          access_token: row.access_token,
        });
        yield* publishWorkstreams;
        return yield* needsConnect(name, reason);
      });

      // A refresh token that the token endpoint refuses gives RefreshRefused. No error has the body of an answer,
      // because the body can have a token.
      const requestRefresh = Effect.fn("McpOAuth.requestRefresh")(function* (
        row: OAuth,
        basic: boolean,
      ) {
        const response = yield* tokenRequest(
          row.token_endpoint,
          { grant_type: "refresh_token", refresh_token: row.refresh_token, resource: row.resource },
          { id: row.client_id, secret: row.client_secret },
          basic,
        ).pipe(
          Effect.mapError(
            () => new RefreshFailed({ reason: "the authorization server did not answer" }),
          ),
        );
        if (response.status === 400 || response.status === 401) {
          return yield* new RefreshRefused();
        }
        if (response.status !== 200) {
          return yield* new RefreshFailed({
            reason: `the authorization server answered with status ${response.status}`,
          });
        }
        const answer = yield* HttpClientResponse.schemaBodyJson(TokenAnswer)(response).pipe(
          Effect.mapError(
            () => new RefreshFailed({ reason: "the authorization server gave no access token" }),
          ),
        );
        if (answer.access_token === "") {
          return yield* new RefreshFailed({
            reason: "the authorization server gave no access token",
          });
        }
        return answer;
      });

      const refreshToken = (row: OAuth) =>
        row.client_secret === ""
          ? requestRefresh(row, false)
          : requestRefresh(row, true).pipe(
              Effect.catchTag("RefreshRefused", () => requestRefresh(row, false)),
            );

      const accessToken = Effect.fn("McpOAuth.accessToken")(function* (id: number, name: string) {
        let refresh = refreshes.get(id);
        if (refresh === undefined) {
          refresh = { lock: yield* Semaphore.make(1), at: undefined };
          refreshes.set(id, refresh);
        }
        const entry = refresh;
        return yield* entry.lock.withPermits(1)(
          Effect.gen(function* () {
            const found = yield* findState(id);
            if (Option.isNone(found)) {
              return "";
            }
            const row = found.value;
            if (row.failure !== "") {
              return yield* needsConnect(name, row.failure);
            }
            if (row.access_token === "") {
              return "";
            }
            const current = yield* Clock.currentTimeMillis;
            let valid = true;
            if (row.expires_at !== null) {
              const expires = DateTime.make(row.expires_at);
              if (Option.isNone(expires)) {
                return yield* Effect.fail(
                  new DatabaseError({ cause: "The token has no valid expiry." }),
                );
              }
              valid = DateTime.toEpochMillis(expires.value) > current;
            }
            if (
              valid &&
              (row.refresh_token === "" ||
                (entry.at !== undefined && current - entry.at < Duration.toMillis(tokenReuse)))
            ) {
              return row.access_token;
            }
            if (row.refresh_token === "") {
              return yield* failWith(name, row, expiredReason);
            }
            const answer = yield* refreshToken(row).pipe(
              Effect.catchTags({
                RefreshRefused: () => failWith(name, row, refusedReason),
                RefreshFailed: (error) =>
                  Effect.fail(
                    new McpRefused({
                      error: `the MCP server ${name} gave no access token: ${error.reason}`,
                    }),
                  ),
              }),
            );
            const expires = yield* expiryOf(answer.expires_in);
            yield* storeRefresh({
              access_token: answer.access_token,
              refresh_token: answer.refresh_token ?? row.refresh_token,
              expires_at: expires,
              now: yield* now,
              server: id,
              current_access_token: row.access_token,
              current_refresh_token: row.refresh_token,
            });
            entry.at = current;
            return answer.access_token;
          }),
        );
      }, Effect.catchTags(toDatabaseError));

      const withTokens = Effect.fn("McpOAuth.withTokens")(function* (
        servers: ReadonlyArray<Server>,
      ) {
        const result: Array<Server> = [];
        for (const server of servers) {
          if (server.kind !== "http") {
            result.push(server);
            continue;
          }
          const token = yield* accessToken(server.id, server.name);
          result.push(
            token === ""
              ? server
              : {
                  ...server,
                  headers: [...server.headers, { name: "Authorization", value: `Bearer ${token}` }],
                },
          );
        }
        return result;
      });

      return McpOAuth.of({ clientDocument, start, finish, disconnect, withTokens });
    }),
  );
}
