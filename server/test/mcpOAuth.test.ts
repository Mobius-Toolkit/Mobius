import { createHash } from "node:crypto";
import { assert, describe, it } from "@effect/vitest";
import { Effect, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { SqlClient } from "effect/sql";
import { McpOAuth } from "../src/McpOAuth.ts";
import { McpServers } from "../src/McpServers.ts";
import { type FakeOAuthOptions, makeFakeOAuth, oauthCode } from "./FakeOAuth.ts";
import { GoCalls, mcpServices, uiURL } from "./mcpKit.ts";

const callbackURL = `${uiURL}/api/mcp-oauth/callback`;

interface Row {
  readonly access_token: string;
  readonly refresh_token: string;
  readonly state: string;
  readonly code_verifier: string;
  readonly failure: string;
  readonly expires_at: string | null;
  readonly client_id: string;
}

const world = Effect.fn("world")(function* (options: FakeOAuthOptions) {
  const fake = yield* makeFakeOAuth(options);
  const servers = yield* McpServers;
  const oauth = yield* McpOAuth;
  const sql = yield* SqlClient.SqlClient;
  const { server } = yield* servers.add("owner", {
    name: "files",
    kind: "http",
    url: `${fake.url}/mcp`,
    headers: [],
    command: "",
    args: [],
    env: [],
  });

  const start = Effect.fn("world.start")(function* (clientId = "", clientSecret = "") {
    const url = yield* oauth.start("owner", server.id, clientId, clientSecret);
    return new URL(url).searchParams;
  });
  const answer = (authorization: URLSearchParams) =>
    oauth.finish(oauthCode, authorization.get("state") ?? "", fake.url, "");
  const row = Effect.gen(function* () {
    const rows = yield* sql<Row>`SELECT * FROM mcp_server_oauth WHERE server = ${server.id}`;
    return rows[0];
  });
  const listed = Effect.gen(function* () {
    const [only] = yield* servers.list("owner");
    return { state: only?.oauth, reason: only?.oauthReason, text: JSON.stringify(only) };
  });
  const connect = Effect.gen(function* () {
    const authorization = yield* start();
    yield* answer(authorization);
    return authorization;
  });
  return { fake, servers, oauth, server, start, answer, row, listed, connect };
});

const inMcp = <A, E>(
  effect: Effect.Effect<A, E, McpServers | McpOAuth | GoCalls | SqlClient.SqlClient | Scope.Scope>,
  ui?: string,
) => effect.pipe(Effect.provide(mcpServices(ui)));

const failureText = (failure: { readonly _tag: string }) =>
  "error" in failure && typeof failure.error === "string" ? failure.error : "";

const all = { documents: true, register: true, issuer: true } as const;
const registering = { documents: false, register: true, issuer: true } as const;

describe("the OAuth flow of an MCP server", () => {
  it.effect("stores the tokens at the callback, and the list gives connected with no token", () =>
    inMcp(
      Effect.gen(function* () {
        const w = yield* world(registering);
        assert.strictEqual(w.server.oauth, "none");

        const authorization = yield* w.start();

        assert.strictEqual(authorization.get("code_challenge_method"), "S256");
        assert.strictEqual(authorization.get("resource"), `${w.fake.url}/mcp`);
        assert.strictEqual(authorization.get("redirect_uri"), callbackURL);
        assert.strictEqual(authorization.get("client_id"), "registered-client");
        assert.strictEqual(authorization.get("response_type"), "code");
        assert.strictEqual(authorization.get("scope"), "files:read offline_access");
        assert.strictEqual(w.fake.state.registrations.length, 1);
        assert.include(w.fake.state.registrations[0], callbackURL);
        assert.strictEqual((yield* w.listed).state, "none");

        const finished = yield* w.answer(authorization);

        assert.strictEqual(finished.server, w.server.id);
        assert.strictEqual(finished.record.text, "You connected the MCP server files.");
        const stored = yield* w.row;
        assert.deepStrictEqual(
          [
            stored?.access_token,
            stored?.refresh_token,
            stored?.state,
            stored?.code_verifier,
            stored?.failure,
          ],
          ["access-1", "refresh-1", "", "", ""],
        );
        assert.isNotNull(stored?.expires_at);
        const [request] = w.fake.state.codeRequests;
        const verifier = request?.form.get("code_verifier") ?? "";
        assert.strictEqual(
          createHash("sha256").update(verifier).digest("base64url"),
          authorization.get("code_challenge"),
        );
        assert.strictEqual(request?.form.get("grant_type"), "authorization_code");
        assert.strictEqual(request?.form.get("resource"), `${w.fake.url}/mcp`);
        assert.strictEqual(request?.form.get("redirect_uri"), callbackURL);
        assert.isTrue(
          request?.form.get("client_id") === "registered-client" ||
            request?.basic?.user === "registered-client",
        );
        assert.isTrue(
          request?.form.get("client_secret") === "registered-secret" ||
            request?.basic?.password === "registered-secret",
        );
        const after = yield* w.listed;
        assert.deepStrictEqual([after.state, after.reason], ["connected", ""]);
        for (const secret of ["access-1", "refresh-1", "registered-secret", verifier, oauthCode]) {
          assert.notInclude(after.text, secret);
        }
      }),
    ),
  );

  it.effect("uses the client document of Mobius as the client ID when the server supports it", () =>
    inMcp(
      Effect.gen(function* () {
        const w = yield* world({ documents: true, register: true, issuer: false });

        const authorization = yield* w.start();
        const document = yield* w.oauth.clientDocument;

        assert.strictEqual(authorization.get("client_id"), `${uiURL}/api/mcp-oauth/client`);
        assert.deepStrictEqual(w.fake.state.registrations, []);
        assert.deepStrictEqual(document, {
          client_id: `${uiURL}/api/mcp-oauth/client`,
          client_name: "Mobius",
          redirect_uris: [callbackURL],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        });
      }),
    ),
  );

  it.effect("has no client document when the config has no ui_url", () =>
    inMcp(
      Effect.gen(function* () {
        const failure = yield* McpOAuth.use((oauth) => oauth.clientDocument).pipe(Effect.flip);
        assert.strictEqual(failure._tag, "McpNotFound");
      }),
      "",
    ),
  );

  it.effect("uses the client ID of the request and registers nothing", () =>
    inMcp(
      Effect.gen(function* () {
        const w = yield* world(all);

        const authorization = yield* w.start("owner-client", "owner-secret");
        yield* w.answer(authorization);

        assert.strictEqual(authorization.get("client_id"), "owner-client");
        assert.deepStrictEqual(w.fake.state.registrations, []);
        const [request] = w.fake.state.codeRequests;
        assert.isTrue(
          request?.form.get("client_id") === "owner-client" ||
            request?.basic?.user === "owner-client",
        );
        assert.isTrue(
          request?.form.get("client_secret") === "owner-secret" ||
            request?.basic?.password === "owner-secret",
        );
        assert.notInclude((yield* w.listed).text, "owner-secret");
      }),
    ),
  );

  it.effect("refuses a start when the server has no way to give a client ID", () =>
    inMcp(
      Effect.gen(function* () {
        const w = yield* world({ documents: false, register: false, issuer: true });

        const failure = yield* w.oauth.start("owner", w.server.id, "", "").pipe(Effect.flip);

        assert.strictEqual(failure._tag, "McpRefused");
        assert.include(failureText(failure), "client ID");
        assert.isUndefined(yield* w.row);
      }),
    ),
  );

  const callbackFailures = [
    {
      name: "a wrong state",
      reason: "No connection waits",
      change: (query: { state: string; iss: string; code: string; error: string }) => ({
        ...query,
        state: "wrong",
      }),
    },
    {
      name: "an old flow",
      reason: "more than 10 minutes",
      change: (query: { state: string; iss: string; code: string; error: string }) => query,
      later: true,
    },
    {
      name: "a wrong iss",
      reason: "wrong issuer",
      change: (query: { state: string; iss: string; code: string; error: string }) => ({
        ...query,
        iss: "https://evil.example.com",
      }),
    },
    {
      name: "no iss from a server that sends it",
      reason: "wrong issuer",
      change: (query: { state: string; iss: string; code: string; error: string }) => ({
        ...query,
        iss: "",
      }),
    },
    {
      name: "an error of the authorization server",
      reason: "did not allow",
      change: (query: { state: string; iss: string; code: string; error: string }) => ({
        ...query,
        code: "",
        error: "access_denied",
      }),
    },
  ] as const;

  for (const test of callbackFailures) {
    it.effect(`stores no token for ${test.name} and gives the reason`, () =>
      inMcp(
        Effect.gen(function* () {
          const w = yield* world(registering);
          const authorization = yield* w.start();
          if ("later" in test) {
            yield* TestClock.adjust("11 minutes");
          }
          const query = test.change({
            state: authorization.get("state") ?? "",
            iss: w.fake.url,
            code: oauthCode,
            error: "",
          });

          const failure = yield* w.oauth
            .finish(query.code, query.state, query.iss, query.error)
            .pipe(Effect.flip);

          assert.include(failure.error, test.reason);
          assert.strictEqual(failure.server, test.name === "a wrong state" ? 0 : w.server.id);
          const stored = yield* w.row;
          assert.strictEqual(stored?.access_token, "");
          assert.deepStrictEqual(w.fake.state.codeRequests, []);
          if (test.name !== "a wrong state") {
            const state = yield* w.listed;
            assert.strictEqual(state.state, "reconnect");
            assert.include(state.reason, test.reason);
          }
        }),
      ),
    );
  }

  it.effect(
    "refuses a start for a stdio server, a header Authorization, an unknown id and a bad ui_url",
    () =>
      inMcp(
        Effect.gen(function* () {
          const w = yield* world(registering);
          const stdio = yield* w.servers.add("owner", {
            name: "local",
            kind: "stdio",
            url: "",
            headers: [],
            command: "files-server",
            args: [],
            env: [],
          });
          const keyed = yield* w.servers.add("owner", {
            name: "keyed",
            kind: "http",
            url: `${w.fake.url}/mcp`,
            headers: [{ name: "authorization", value: "Bearer x" }],
            command: "",
            args: [],
            env: [],
          });
          const sql = yield* SqlClient.SqlClient;

          for (const id of [stdio.server.id, keyed.server.id]) {
            const failure = yield* w.oauth.start("owner", id, "", "").pipe(Effect.flip);
            assert.strictEqual(failure._tag, "McpRefused");
          }
          const unknown = yield* w.oauth.start("owner", 999, "", "").pipe(Effect.flip);

          assert.strictEqual(unknown._tag, "McpNotFound");
          assert.deepStrictEqual(yield* sql`SELECT * FROM mcp_server_oauth`, []);
        }),
      ),
  );

  for (const ui of ["", "http://mobius.example.com"]) {
    it.effect(`refuses a start with the ui_url "${ui}"`, () =>
      inMcp(
        Effect.gen(function* () {
          const w = yield* world(registering);

          const failure = yield* w.oauth.start("owner", w.server.id, "", "").pipe(Effect.flip);

          assert.strictEqual(failure._tag, "McpRefused");
          assert.include(failureText(failure), "ui_url");
          assert.isUndefined(yield* w.row);
        }),
        ui,
      ),
    );
  }

  it.effect("removes the tokens at a disconnect, and the server gives none", () =>
    inMcp(
      Effect.gen(function* () {
        const w = yield* world(registering);
        yield* w.connect;
        assert.strictEqual((yield* w.listed).state, "connected");

        const record = yield* w.oauth.disconnect("owner", w.server.id);

        assert.strictEqual(record.text, "You disconnected the MCP server files.");
        assert.isUndefined(yield* w.row);
        assert.strictEqual((yield* w.listed).state, "none");
        const unknown = yield* w.oauth.disconnect("owner", 999).pipe(Effect.flip);
        assert.strictEqual(unknown._tag, "McpNotFound");
      }),
    ),
  );

  it.effect("keeps the tokens of a new start until the new flow stores new tokens", () =>
    inMcp(
      Effect.gen(function* () {
        const w = yield* world(registering);
        const first = yield* w.connect;

        const second = yield* w.start();

        const stored = yield* w.row;
        assert.deepStrictEqual(
          [stored?.access_token, stored?.refresh_token, stored?.state],
          ["access-1", "refresh-1", second.get("state")],
        );
        assert.notStrictEqual(second.get("state"), first.get("state"));
        assert.strictEqual((yield* w.listed).state, "connected");
        const replaced = yield* w.answer(first).pipe(Effect.flip);
        assert.strictEqual(replaced._tag, "McpFlowFailed");
      }),
    ),
  );

  const changes = [
    ["a new URL", { url: "https://other.example.com/mcp" }],
    ["a header Authorization", { headers: [{ name: "authorization", value: "Bearer x" }] }],
    ["a stdio kind", { kind: "stdio", command: "files-server", url: "" }],
  ] as const;

  for (const [name, change] of changes) {
    it.effect(`removes the OAuth connection for ${name}`, () =>
      inMcp(
        Effect.gen(function* () {
          const w = yield* world(registering);
          yield* w.connect;

          const updated = yield* w.servers.update("owner", w.server.id, {
            name: "files",
            kind: "http",
            url: `${w.fake.url}/mcp`,
            headers: [],
            command: "",
            args: [],
            env: [],
            ...change,
          });

          assert.strictEqual(updated.server.oauth, "none");
          assert.isUndefined(yield* w.row);
          assert.strictEqual((yield* w.listed).state, "none");
        }),
      ),
    );
  }

  it.effect("keeps the OAuth connection for a change that keeps the URL", () =>
    inMcp(
      Effect.gen(function* () {
        const w = yield* world(registering);
        yield* w.connect;

        const updated = yield* w.servers.update("owner", w.server.id, {
          name: "renamed",
          kind: "http",
          url: `${w.fake.url}/mcp`,
          headers: [{ name: "X-Site", value: "site" }],
          command: "",
          args: [],
          env: [],
        });

        assert.strictEqual(updated.server.oauth, "connected");
        assert.strictEqual((yield* w.row)?.access_token, "access-1");
      }),
    ),
  );

  it.effect("refuses a registration that does not decode, with no secret", () =>
    inMcp(
      Effect.gen(function* () {
        const w = yield* world(registering);
        w.fake.state.badRegistration = true;

        const failure = yield* w.oauth.start("owner", w.server.id, "", "").pipe(Effect.flip);

        assert.strictEqual(failure._tag, "McpRefused");
        assert.include(failureText(failure), "registration");
        assert.notInclude(failureText(failure), "s3cret");
        assert.isUndefined(yield* w.row);
      }),
    ),
  );

  it.effect(
    "uses the client of the stored tokens for a new start, and another client removes them",
    () =>
      inMcp(
        Effect.gen(function* () {
          const w = yield* world(registering);
          w.fake.state.newClients = true;
          const first = yield* w.connect;

          const second = yield* w.start();

          assert.deepStrictEqual(
            [first.get("client_id"), second.get("client_id")],
            ["client-1", "client-1"],
          );
          assert.strictEqual(w.fake.state.registrations.length, 1);
          assert.strictEqual((yield* w.row)?.access_token, "access-1");

          const third = yield* w.start("owner-client");

          assert.strictEqual(third.get("client_id"), "owner-client");
          const stored = yield* w.row;
          assert.deepStrictEqual(
            [stored?.access_token, stored?.refresh_token, stored?.state],
            ["", "", third.get("state")],
          );
          assert.strictEqual((yield* w.listed).state, "none");
        }),
      ),
  );

  it.effect("keeps a connected server connected when a new flow fails", () =>
    inMcp(
      Effect.gen(function* () {
        const w = yield* world(registering);
        yield* w.connect;
        const second = yield* w.start();

        const failure = yield* w.oauth
          .finish("", second.get("state") ?? "", "", "access_denied")
          .pipe(Effect.flip);

        assert.strictEqual(failure.server, w.server.id);
        const state = yield* w.listed;
        assert.deepStrictEqual([state.state, state.reason], ["connected", ""]);
        const stored = yield* w.row;
        assert.deepStrictEqual(
          [
            stored?.access_token,
            stored?.refresh_token,
            stored?.state,
            stored?.code_verifier,
            stored?.failure,
          ],
          ["access-1", "refresh-1", "", "", ""],
        );
      }),
    ),
  );

  it.effect("uses the new secret of the stored client ID and keeps the tokens", () =>
    inMcp(
      Effect.gen(function* () {
        const w = yield* world(registering);
        const first = yield* w.start("owner-client", "old");
        yield* w.answer(first);

        const second = yield* w.start("owner-client", "new");

        const stored = yield* w.row;
        assert.deepStrictEqual(
          [stored?.access_token, stored?.state],
          ["access-1", second.get("state")],
        );
        yield* w.answer(second);
        const request = w.fake.state.codeRequests[1];
        assert.isTrue(
          request?.form.get("client_secret") === "new" || request?.basic?.password === "new",
        );
      }),
    ),
  );
});
