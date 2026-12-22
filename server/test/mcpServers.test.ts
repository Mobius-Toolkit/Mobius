import { assert, describe, it } from "@effect/vitest";
import { Effect, Ref, type Scope } from "effect";
import { SqlClient } from "effect/sql";
import { McpServers, type ServerInput } from "../src/McpServers.ts";
import { filesBody, GoCalls, makeadirBody, mcpServices } from "./mcpKit.ts";

const inMcp = <A, E>(
  effect: Effect.Effect<A, E, McpServers | GoCalls | SqlClient.SqlClient | Scope.Scope>,
) => effect.pipe(Effect.provide(mcpServices()));

const add = (body: typeof filesBody | typeof makeadirBody) =>
  McpServers.use((servers) => servers.add("owner", body));

describe("the MCP servers of an organization", () => {
  it.effect("give the names of the secrets and no secret value, and add a Record line", () =>
    inMcp(
      Effect.gen(function* () {
        const servers = yield* McpServers;
        const calls = yield* GoCalls;
        const http = yield* add(makeadirBody);
        yield* add(filesBody);

        const listed = yield* servers.list("owner");

        assert.deepStrictEqual(
          listed.map((server) => [server.name, server.kind, server.oauth]),
          [
            ["files", "stdio", "none"],
            ["makeadir", "http", "none"],
          ],
        );
        assert.deepStrictEqual(http.server.headers, makeadirBody.headers);
        assert.deepStrictEqual(http.record, {
          text: "You added the MCP server makeadir.",
          chats: [{ organization: "owner", repository: "", workstream: 0 }],
          links: [
            { text: "makeadir", kind: "mcp_server", repository: "", number: 0, name: "makeadir" },
          ],
        });
        assert.strictEqual(yield* Ref.get(calls.publishes), 2);
      }),
    ),
  );

  it.effect(
    "keep the stored value for an empty value in a change and replace it with a new value",
    () =>
      inMcp(
        Effect.gen(function* () {
          const servers = yield* McpServers;
          const { server } = yield* add(makeadirBody);
          yield* servers.selectForWorkstream("owner/shop", 12, [server.id]);

          yield* servers.update("owner", server.id, {
            ...makeadirBody,
            headers: [
              { name: "Authorization", value: "" },
              { name: "X-Site", value: "new-site" },
            ],
          });

          const [stored] = yield* servers.selected("owner/shop", 12);
          assert.deepStrictEqual(stored?.headers, [
            { name: "Authorization", value: "Bearer secret-token" },
            { name: "X-Site", value: "new-site" },
          ]);
        }),
      ),
  );

  it.effect(
    "refuse a server that fails a rule with 422, a taken name with 409 and an unknown id with 404",
    () =>
      inMcp(
        Effect.gen(function* () {
          const servers = yield* McpServers;
          const first = yield* add(filesBody);
          const refusals: ReadonlyArray<readonly [ServerInput, string]> = [
            [
              { ...filesBody, name: "bad name" },
              "The name of an MCP server has only letters, digits, - and _.",
            ],
            [{ ...filesBody, name: "MOBIUS" }, "The name of an MCP server must not be mobius."],
            [{ ...filesBody, kind: "pipe" }, "The kind of an MCP server is http or stdio."],
            [
              { ...filesBody, command: " " },
              "The command of a stdio MCP server must not be empty.",
            ],
            [
              { ...filesBody, name: "other", env: [{ name: "K", value: "" }] },
              "The env K needs a value.",
            ],
            [
              {
                ...filesBody,
                name: "other",
                env: [
                  { name: "K", value: "a" },
                  { name: "K", value: "b" },
                ],
              },
              "The env K is twice in the server.",
            ],
            [
              { ...filesBody, name: "other", env: [{ name: " ", value: "a" }] },
              "The name of a env must not be empty.",
            ],
            [
              { ...makeadirBody, url: "makeadir.example.com" },
              "The url of an http MCP server must be an absolute http or https URL.",
            ],
          ];

          for (const [body, error] of refusals) {
            const failure = yield* servers.add("owner", body).pipe(Effect.flip);
            assert.deepStrictEqual(
              [failure._tag, "error" in failure ? failure.error : ""],
              ["McpRefused", error],
            );
          }
          const taken = yield* servers.add("owner", filesBody).pipe(Effect.flip);
          const unknownChange = yield* servers.update("owner", 999, filesBody).pipe(Effect.flip);
          const otherOrganization = yield* servers
            .update("other", first.server.id, filesBody)
            .pipe(Effect.flip);
          const unknownRemove = yield* servers.remove("owner", 999).pipe(Effect.flip);

          assert.strictEqual(taken._tag, "McpNameTaken");
          assert.strictEqual(unknownChange._tag, "McpNotFound");
          assert.strictEqual(otherOrganization._tag, "McpNotFound");
          assert.strictEqual(unknownRemove._tag, "McpNotFound");
          assert.strictEqual((yield* servers.list("owner")).length, 1);
        }),
      ),
  );

  it.effect(
    "give the selection of a Workstream, and a delete of a server removes it from the selection",
    () =>
      inMcp(
        Effect.gen(function* () {
          const servers = yield* McpServers;
          const calls = yield* GoCalls;
          const files = yield* add(filesBody);
          const site = yield* add(makeadirBody);

          const record = yield* servers.selectForWorkstream("owner/shop", 12, [
            site.server.id,
            files.server.id,
            files.server.id,
          ]);

          assert.strictEqual(
            record.text,
            "You set the MCP servers of the Workstream to files, makeadir.",
          );
          assert.deepStrictEqual(record.chats, [
            { organization: "owner", repository: "owner/shop", workstream: 12 },
          ]);
          assert.deepStrictEqual(
            record.links.map((link) => link.name),
            ["files", "makeadir"],
          );
          yield* servers.remove("owner", files.server.id);
          assert.deepStrictEqual(
            (yield* servers.selected("owner/shop", 12)).map((server) => server.name),
            ["makeadir"],
          );
          const cleared = yield* servers.selectForWorkstream("owner/shop", 12, []);
          assert.strictEqual(cleared.text, "You cleared the MCP servers of the Workstream.");
          assert.deepStrictEqual(cleared.links, []);
          assert.deepStrictEqual(yield* servers.selected("owner/shop", 12), []);
          assert.isAbove(yield* Ref.get(calls.publishes), 4);
        }),
      ),
  );

  it.effect(
    "refuse a selection of an unknown Workstream with 404 and of a server of another organization with 422",
    () =>
      inMcp(
        Effect.gen(function* () {
          const servers = yield* McpServers;
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO mcp_servers (organization, name, kind, url, headers, command, args, env, updated_at)
          VALUES ('elsewhere', 'files', 'stdio', '', '[]', 'x', '[]', '[]', '')`;
          const [foreign] = yield* sql<{ id: number }>`SELECT id FROM mcp_servers`;

          const unknown = yield* servers
            .selectForWorkstream("owner/shop", 99, [])
            .pipe(Effect.flip);
          const refused = yield* servers
            .selectForWorkstream("owner/shop", 12, [foreign?.id ?? 0])
            .pipe(Effect.flip);

          assert.strictEqual(unknown._tag, "McpNotFound");
          assert.deepStrictEqual(
            [refused._tag, "error" in refused ? refused.error : ""],
            ["McpRefused", `The organization owner has no MCP server ${foreign?.id}.`],
          );
        }),
      ),
  );

  it.effect(
    "give the http servers before the stdio servers, each kind in name order, with the secrets",
    () =>
      inMcp(
        Effect.gen(function* () {
          const servers = yield* McpServers;
          const files = yield* add(filesBody);
          const site = yield* add(makeadirBody);
          const second = yield* servers.add("owner", { ...makeadirBody, name: "alpha" });
          yield* servers.selectForWorkstream("owner/shop", 12, [
            files.server.id,
            site.server.id,
            second.server.id,
          ]);

          const selected = yield* servers.selected("owner/shop", 12);

          assert.deepStrictEqual(
            selected.map((server) => server.name),
            ["alpha", "makeadir", "files"],
          );
          assert.deepStrictEqual(selected[2]?.env, [{ name: "FILES_KEY", value: "env-secret" }]);
        }),
      ),
  );

  it.effect("ignore a pair of the other kind and give empty lists for a server with no args", () =>
    inMcp(
      Effect.gen(function* () {
        const servers = yield* McpServers;
        const stdio = yield* servers.add("owner", {
          ...filesBody,
          url: "https://ignored.example.com",
          headers: [{ name: "X", value: "ignored" }],
        });
        const http = yield* servers.add("owner", {
          ...makeadirBody,
          command: "ignored",
          args: ["ignored"],
          env: [{ name: "K", value: "ignored" }],
        });

        assert.deepStrictEqual([stdio.server.url, stdio.server.headers], ["", []]);
        assert.deepStrictEqual(
          [http.server.command, http.server.args, http.server.env],
          ["", [], []],
        );
      }),
    ),
  );
});
