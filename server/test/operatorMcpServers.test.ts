import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { SqlClient } from "effect/sql";
import { McpOAuth } from "../src/McpOAuth.ts";
import { McpServers } from "../src/McpServers.ts";
import { type FakeOAuthOptions, makeFakeOAuth, oauthCode } from "./FakeOAuth.ts";
import { GoCalls, mcpServices } from "./mcpKit.ts";
import { waitUntil } from "./voiceKit.ts";

const tokens = ["access-1", "refresh-1", "access-2", "refresh-2", "access-3", "refresh-3"];

// The server "files" has the header X-Team, is connected through the fake authorization server and is selected for the
// Workstreams #12 and #13.
const connected = Effect.fn("connected")(function* (options: FakeOAuthOptions) {
  const fake = yield* makeFakeOAuth(options);
  const servers = yield* McpServers;
  const oauth = yield* McpOAuth;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO workstreams (repository, number, state) VALUES ('owner/shop', 13, 'open')`;
  const { server } = yield* servers.add("owner", {
    name: "files",
    kind: "http",
    url: `${fake.url}/mcp`,
    headers: [{ name: "X-Team", value: "shop-team" }],
    command: "",
    args: [],
    env: [],
  });
  const url = yield* oauth.start("owner", server.id, "", "");
  yield* oauth.finish(oauthCode, new URL(url).searchParams.get("state") ?? "", fake.url, "");
  yield* servers.selectForWorkstream("owner/shop", 12, [server.id]);
  yield* servers.selectForWorkstream("owner/shop", 13, [server.id]);
  const operator = servers.selected("owner/shop", 12).pipe(Effect.flatMap(oauth.withTokens));
  const row = Effect.gen(function* () {
    const rows = yield* sql<{
      access_token: string;
      refresh_token: string;
      failure: string;
      expires_at: string | null;
    }>`SELECT * FROM mcp_server_oauth WHERE server = ${server.id}`;
    return rows[0];
  });
  const state = servers
    .list("owner")
    .pipe(Effect.map(([only]) => [only?.oauth, only?.oauthReason]));
  return { fake, servers, oauth, server, operator, row, state };
});

const inMcp = <A, E>(
  effect: Effect.Effect<A, E, McpServers | McpOAuth | GoCalls | SqlClient.SqlClient | Scope.Scope>,
) => effect.pipe(Effect.provide(mcpServices()));

const registering = { documents: false, register: true, issuer: true } as const;
const documents = { documents: true, register: false, issuer: true } as const;

const authorization = (
  servers: ReadonlyArray<{
    readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  }>,
) => servers.map((server) => server.headers);

describe("the servers of an Operator with OAuth", () => {
  it.effect("refresh the token and send it after the other headers", () =>
    inMcp(
      Effect.gen(function* () {
        const w = yield* connected(documents);

        const servers = yield* w.operator;

        assert.deepStrictEqual(authorization(servers), [
          [
            { name: "X-Team", value: "shop-team" },
            { name: "Authorization", value: "Bearer access-2" },
          ],
        ]);
        const [refresh, ...rest] = w.fake.state.refreshes;
        assert.deepStrictEqual(rest, []);
        assert.strictEqual(refresh?.form.get("grant_type"), "refresh_token");
        assert.strictEqual(refresh?.form.get("refresh_token"), "refresh-1");
        assert.strictEqual(refresh?.form.get("resource"), `${w.fake.url}/mcp`);
        assert.strictEqual(
          refresh?.form.get("client_id"),
          "https://mobius.example.com/api/mcp-oauth/client",
        );
        const row = yield* w.row;
        assert.deepStrictEqual(
          [row?.access_token, row?.refresh_token, row?.failure],
          ["access-2", "refresh-2", ""],
        );
        assert.isNotNull(row?.expires_at);
        assert.deepStrictEqual(yield* w.state, ["connected", ""]);
      }),
    ),
  );

  it.effect("send a client secret in the form when the server refuses it in the header", () =>
    inMcp(
      Effect.gen(function* () {
        const w = yield* connected(registering);
        w.fake.state.postOnly = true;

        const servers = yield* w.operator;

        const refreshes = w.fake.state.refreshes;
        assert.strictEqual(refreshes.length, 2);
        assert.isDefined(refreshes[0]?.basic);
        assert.isUndefined(refreshes[1]?.basic);
        assert.strictEqual(refreshes[1]?.form.get("client_id"), "registered-client");
        assert.strictEqual(refreshes[1]?.form.get("client_secret"), "registered-secret");
        assert.deepStrictEqual(servers[0]?.headers.at(-1), {
          name: "Authorization",
          value: "Bearer access-3",
        });
      }),
    ),
  );

  it.live("refresh a token that two Operators share one time and give both the same token", () =>
    inMcp(
      Effect.gen(function* () {
        const w = yield* connected(documents);
        yield* w.fake.hold;
        const first = yield* Effect.forkChild(w.operator);
        const second = yield* Effect.forkChild(w.operator);
        yield* waitUntil(Effect.sync(() => w.fake.state.refreshes.length === 1));
        yield* w.fake.release;

        const results = [yield* Fiber.join(first), yield* Fiber.join(second)];

        assert.strictEqual(w.fake.state.refreshes.length, 1);
        assert.deepStrictEqual(
          results.map((servers) => servers[0]?.headers.at(-1)),
          [
            { name: "Authorization", value: "Bearer access-2" },
            { name: "Authorization", value: "Bearer access-2" },
          ],
        );
      }),
    ),
  );

  it.live("do not overwrite the tokens that a client change cleared during the request", () =>
    inMcp(
      Effect.gen(function* () {
        const w = yield* connected(documents);
        yield* w.fake.hold;
        const operator = yield* Effect.forkChild(w.operator);
        yield* waitUntil(Effect.sync(() => w.fake.state.refreshes.length === 1));
        yield* w.oauth.start("owner", w.server.id, "new-client", "new-secret");
        yield* w.fake.release;

        const servers = yield* Fiber.join(operator);

        const row = yield* w.row;
        assert.deepStrictEqual([row?.access_token, row?.refresh_token], ["", ""]);
        assert.deepStrictEqual(yield* w.state, ["none", ""]);
        assert.deepStrictEqual(servers[0]?.headers.at(-1), {
          name: "Authorization",
          value: "Bearer access-2",
        });
      }),
    ),
  );

  it.effect(
    "fail when the token endpoint refuses the refresh token, and ask for a new Connect",
    () =>
      inMcp(
        Effect.gen(function* () {
          const w = yield* connected(documents);
          w.fake.state.answer = {
            status: 400,
            body: `{"error":"invalid_grant","error_description":"refresh-1 is revoked"}`,
          };

          const failure = yield* w.operator.pipe(Effect.flip);

          const reason = "The authorization server refused the refresh token.";
          assert.deepStrictEqual(
            [failure._tag, "error" in failure ? failure.error : ""],
            ["McpRefused", `the MCP server files needs a new Connect: ${reason}`],
          );
          assert.deepStrictEqual(yield* w.state, ["reconnect", reason]);
          assert.strictEqual((yield* w.row)?.failure, reason);

          const again = yield* w.operator.pipe(Effect.flip);

          assert.strictEqual(w.fake.state.refreshes.length, 1);
          assert.strictEqual(again._tag, "McpRefused");
        }),
      ),
  );

  it.effect("fail when the token endpoint fails, and keep the server connected", () =>
    inMcp(
      Effect.gen(function* () {
        const w = yield* connected(documents);
        w.fake.state.answer = { status: 503, body: "refresh-1 access-1" };

        const failure = yield* w.operator.pipe(Effect.flip);

        assert.deepStrictEqual(
          [failure._tag, "error" in failure ? failure.error : ""],
          [
            "McpRefused",
            "the MCP server files gave no access token: the authorization server answered with status 503",
          ],
        );
        assert.deepStrictEqual(yield* w.state, ["connected", ""]);
        const row = yield* w.row;
        assert.deepStrictEqual(
          [row?.access_token, row?.refresh_token, row?.failure],
          ["access-1", "refresh-1", ""],
        );
      }),
    ),
  );

  it.effect("have no token in an error text for a refresh that succeeds or fails", () =>
    inMcp(
      Effect.gen(function* () {
        const w = yield* connected(documents);
        yield* w.operator;
        yield* TestClock.adjust("2 hours");
        w.fake.state.answer = { status: 502, body: "refresh-2 access-2 refresh-3 access-3" };
        const unavailable = yield* w.operator.pipe(Effect.flip);
        w.fake.state.answer = {
          status: 400,
          body: `{"error":"invalid_grant","error_description":"refresh-2 access-2 is revoked"}`,
        };
        const refused = yield* w.operator.pipe(Effect.flip);

        for (const failure of [unavailable, refused]) {
          const text = "error" in failure ? failure.error : "";
          assert.include(text, "the MCP server files");
          for (const token of tokens) {
            assert.notInclude(text, token);
          }
        }
        assert.deepStrictEqual((yield* w.state)[0], "reconnect");
      }),
    ),
  );
});
