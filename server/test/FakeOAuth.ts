import { BunHttpServer } from "@effect/platform-bun";
import { Deferred, Effect } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { NetAddress } from "effect/net";

export interface FakeOAuthOptions {
  // The authorization server supports the Client ID Metadata Document.
  readonly documents: boolean;
  // The authorization server has a registration endpoint.
  readonly register: boolean;
  // The authorization server sends the iss parameter.
  readonly issuer: boolean;
}

export interface TokenRequest {
  readonly form: URLSearchParams;
  readonly basic: { readonly user: string; readonly password: string } | undefined;
}

export const oauthCode = "the-code";

const json = (body: object, status = 200) => HttpServerResponse.jsonUnsafe(body, { status });

const basicOf = (header: string | undefined) => {
  if (header === undefined || !header.startsWith("Basic ")) {
    return undefined;
  }
  const [user = "", password = ""] = atob(header.slice("Basic ".length)).split(":");
  return { user: decodeURIComponent(user), password: decodeURIComponent(password) };
};

// An MCP server at /mcp that asks for authorization, and the authorization server of that server. Its token endpoint
// gives access-1 and refresh-1 for the code, and access-N and refresh-N for the Nth refresh, unless `answer` is set.
export const makeFakeOAuth = Effect.fn("FakeOAuth.make")(function* (options: FakeOAuthOptions) {
  const state: {
    newClients: boolean;
    badRegistration: boolean;
    // The token endpoint refuses a request with the client in the header Authorization.
    postOnly: boolean;
    answer: { readonly status: number; readonly body: string } | undefined;
    gate: Deferred.Deferred<void> | undefined;
    registrations: Array<string>;
    codeRequests: Array<TokenRequest>;
    refreshes: Array<TokenRequest>;
  } = {
    newClients: false,
    badRegistration: false,
    postOnly: false,
    answer: undefined,
    gate: undefined,
    registrations: [],
    codeRequests: [],
    refreshes: [],
  };
  const server = yield* BunHttpServer.make({ hostname: "127.0.0.1", port: 0 });
  if (!NetAddress.isInetAddressV4(server.address)) {
    return yield* Effect.die("The fake OAuth server listens on an IPv4 address.");
  }
  const url = `http://127.0.0.1:${server.address.port}`;

  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const route = `${request.method} ${new URL(request.url, url).pathname}`;
      switch (route) {
        case "POST /mcp":
          return HttpServerResponse.empty({
            status: 401,
            headers: {
              "www-authenticate": `Bearer resource_metadata="${url}/.well-known/oauth-protected-resource/mcp", scope="files:read"`,
            },
          });
        case "GET /.well-known/oauth-protected-resource/mcp":
          return json({
            resource: `${url}/mcp`,
            authorization_servers: [url],
            scopes_supported: ["files:read", "files:write"],
          });
        case "GET /.well-known/oauth-authorization-server":
          return json({
            issuer: url,
            authorization_endpoint: `${url}/authorize`,
            token_endpoint: `${url}/token`,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
            scopes_supported: ["files:read", "offline_access"],
            client_id_metadata_document_supported: options.documents,
            authorization_response_iss_parameter_supported: options.issuer,
            ...(options.register ? { registration_endpoint: `${url}/register` } : {}),
          });
        case "POST /register": {
          state.registrations.push(yield* request.text);
          if (state.badRegistration) {
            return json(
              { client_id: "c", client_secret: "s3cret", client_id_issued_at: "2026-11-09" },
              201,
            );
          }
          const clientId = state.newClients
            ? `client-${state.registrations.length}`
            : "registered-client";
          return json({ client_id: clientId, client_secret: "registered-secret" }, 201);
        }
        case "POST /token": {
          const form = new URLSearchParams(yield* request.text);
          const token = { form, basic: basicOf(request.headers["authorization"]) };
          if (form.get("grant_type") === "authorization_code") {
            state.codeRequests.push(token);
            if (form.get("code") !== oauthCode) {
              return json({ error: "invalid_grant" }, 400);
            }
            return json({
              access_token: "access-1",
              refresh_token: "refresh-1",
              token_type: "Bearer",
              expires_in: 3600,
            });
          }
          state.refreshes.push(token);
          const number = state.refreshes.length;
          const { answer, gate } = state;
          if (gate !== undefined) {
            yield* Deferred.await(gate);
          }
          if (state.postOnly && token.basic !== undefined) {
            return json({ error: "invalid_client" }, 401);
          }
          if (answer !== undefined) {
            return HttpServerResponse.text(answer.body, { status: answer.status });
          }
          return json({
            access_token: `access-${number + 1}`,
            refresh_token: `refresh-${number + 1}`,
            token_type: "Bearer",
            expires_in: 3600,
          });
        }
        default:
          return json({ error: "not found" }, 404);
      }
    }),
  );

  const release = Effect.suspend(() => {
    const gate = state.gate;
    state.gate = undefined;
    return gate === undefined ? Effect.void : Deferred.succeed(gate, undefined);
  });
  // The server waits for its held requests when it stops.
  yield* Effect.addFinalizer(() => release);

  return {
    url,
    state,
    // Each next refresh waits for release before it answers.
    hold: Effect.sync(() => {
      state.gate = Deferred.makeUnsafe<void>();
    }),
    release,
  };
});
