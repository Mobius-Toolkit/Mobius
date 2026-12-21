import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { McpNameTaken, McpNotFound, type McpPair, McpRefused } from "./api/McpServers.ts";
import type { McpServerBody } from "./api/McpServers.ts";
import { type ChatRecord, GoSocket } from "./GoSocket.ts";
import {
  hasAuthorizationHeader,
  OAuthRow,
  oauthState,
  ServerRow,
  required,
  toDatabaseError,
} from "./mcp/Rows.ts";
import type { OAuthState, Server } from "./mcp/Rows.ts";

type Pair = typeof McpPair.Type;
export type ServerInput = typeof McpServerBody.Type;
export type ServerWithState = Server & OAuthState;
export type OwnerRecord = typeof ChatRecord.Type;

const serverName = /^[A-Za-z0-9_-]+$/;

const noServer = () => new McpNotFound({ error: "the organization has no such MCP server" });

const link = (name: string) => ({
  text: name,
  kind: "mcp_server",
  repository: "",
  number: 0,
  name,
});

export const serverRecord = (verb: string, name: string, organization: string): OwnerRecord => ({
  text: `You ${verb} the MCP server ${name}.`,
  chats: [{ organization, repository: "", workstream: 0 }],
  links: [link(name)],
});

const refuse = (text: string) => new McpRefused({ error: text });

const checkPairs = (
  label: string,
  pairs: ReadonlyArray<Pair>,
  stored: ReadonlyArray<Pair>,
): McpRefused | undefined => {
  const seen = new Set<string>();
  for (const pair of pairs) {
    if (pair.name.trim() === "") {
      return refuse(`The name of a ${label} must not be empty.`);
    }
    if (seen.has(pair.name)) {
      return refuse(`The ${label} ${pair.name} is twice in the server.`);
    }
    seen.add(pair.name);
    if (pair.value === "" && !stored.some((old) => old.name === pair.name)) {
      return refuse(`The ${label} ${pair.name} needs a value.`);
    }
  }
  return undefined;
};

// An empty value is allowed only for a name that old has.
const checkServer = (input: ServerInput, old: Server | undefined): McpRefused | undefined => {
  if (!serverName.test(input.name)) {
    return refuse("The name of an MCP server has only letters, digits, - and _.");
  }
  if (input.name.toLowerCase() === "mobius") {
    return refuse("The name of an MCP server must not be mobius.");
  }
  if (input.kind === "http") {
    const address = URL.parse(input.url);
    if (
      address === null ||
      (address.protocol !== "http:" && address.protocol !== "https:") ||
      address.host === ""
    ) {
      return refuse("The url of an http MCP server must be an absolute http or https URL.");
    }
    return checkPairs("header", input.headers, old?.headers ?? []);
  }
  if (input.kind === "stdio") {
    if (input.command.trim() === "") {
      return refuse("The command of a stdio MCP server must not be empty.");
    }
    return checkPairs("env", input.env, old?.env ?? []);
  }
  return refuse("The kind of an MCP server is http or stdio.");
};

const keepSecrets = (pairs: ReadonlyArray<Pair>, stored: ReadonlyArray<Pair>) =>
  pairs.map((pair) => ({
    name: pair.name,
    value:
      pair.value === "" ? (stored.find((old) => old.name === pair.name)?.value ?? "") : pair.value,
  }));

const withState = (server: Server, states: ReadonlyArray<typeof OAuthRow.Type>) => ({
  ...server,
  ...oauthState(states.find((state) => state.server === server.id)),
});

export class McpServers extends Context.Service<
  McpServers,
  {
    readonly list: (
      organization: string,
    ) => Effect.Effect<ReadonlyArray<ServerWithState>, DatabaseError>;
    readonly add: (
      organization: string,
      input: ServerInput,
    ) => Effect.Effect<
      { server: ServerWithState; record: OwnerRecord },
      McpRefused | McpNameTaken | DatabaseError
    >;
    readonly update: (
      organization: string,
      id: number,
      input: ServerInput,
    ) => Effect.Effect<
      { server: ServerWithState; record: OwnerRecord },
      McpRefused | McpNameTaken | McpNotFound | DatabaseError
    >;
    readonly remove: (
      organization: string,
      id: number,
    ) => Effect.Effect<OwnerRecord, McpNotFound | DatabaseError>;
    readonly selectForWorkstream: (
      repository: string,
      workstream: number,
      ids: ReadonlyArray<number>,
    ) => Effect.Effect<OwnerRecord, McpRefused | McpNotFound | DatabaseError>;
    readonly selected: (
      repository: string,
      workstream: number,
    ) => Effect.Effect<ReadonlyArray<Server>, DatabaseError>;
  }
>()("mobius/server/McpServers") {
  static readonly layer = Layer.effect(
    McpServers,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const goSocket = yield* GoSocket;

      const listServers = SqlSchema.findAll({
        Request: Schema.String,
        Result: ServerRow,
        execute: (organization) =>
          sql`SELECT * FROM mcp_servers WHERE organization = ${organization} ORDER BY name`,
      });

      const listStates = SqlSchema.findAll({
        Request: Schema.String,
        Result: OAuthRow,
        execute: (organization) => sql`
          SELECT o.* FROM mcp_server_oauth o
          JOIN mcp_servers s ON s.id = o.server
          WHERE s.organization = ${organization}`,
      });

      const findServer = SqlSchema.findOneOption({
        Request: Schema.Struct({ id: Schema.Int, organization: Schema.String }),
        Result: ServerRow,
        execute: ({ id, organization }) =>
          sql`SELECT * FROM mcp_servers WHERE id = ${id} AND organization = ${organization}`,
      });

      const findState = SqlSchema.findOneOption({
        Request: Schema.Int,
        Result: OAuthRow,
        execute: (id) => sql`SELECT * FROM mcp_server_oauth WHERE server = ${id}`,
      });

      const namesOf = SqlSchema.findAll({
        Request: Schema.Struct({ organization: Schema.String, id: Schema.Int }),
        Result: Schema.Struct({ name: Schema.String }),
        execute: ({ organization, id }) =>
          sql`SELECT name FROM mcp_servers WHERE organization = ${organization} AND id <> ${id}`,
      });

      const Stored = Schema.Struct({
        organization: Schema.String,
        name: Schema.String,
        kind: Schema.String,
        url: Schema.String,
        headers: Schema.String,
        command: Schema.String,
        args: Schema.String,
        env: Schema.String,
        updated_at: Schema.String,
      });

      const insertServer = SqlSchema.findOneOption({
        Request: Stored,
        Result: ServerRow,
        execute: (row) => sql`
          INSERT INTO mcp_servers (organization, name, kind, url, headers, command, args, env, updated_at)
          VALUES (${row.organization}, ${row.name}, ${row.kind}, ${row.url}, ${row.headers}, ${row.command},
            ${row.args}, ${row.env}, ${row.updated_at})
          RETURNING *`,
      });

      const updateServer = SqlSchema.findOneOption({
        Request: Schema.Struct({ ...Stored.fields, id: Schema.Int }),
        Result: ServerRow,
        execute: (row) => sql`
          UPDATE mcp_servers
          SET name = ${row.name}, kind = ${row.kind}, url = ${row.url}, headers = ${row.headers},
            command = ${row.command}, args = ${row.args}, env = ${row.env}, updated_at = ${row.updated_at}
          WHERE id = ${row.id} AND organization = ${row.organization}
          RETURNING *`,
      });

      const deleteServer = SqlSchema.void({
        Request: Schema.Struct({ id: Schema.Int, organization: Schema.String }),
        execute: ({ id, organization }) =>
          sql`DELETE FROM mcp_servers WHERE id = ${id} AND organization = ${organization}`,
      });

      const deleteState = SqlSchema.void({
        Request: Schema.Int,
        execute: (id) => sql`DELETE FROM mcp_server_oauth WHERE server = ${id}`,
      });

      const clearSelection = SqlSchema.void({
        Request: Schema.Struct({ repository: Schema.String, workstream: Schema.Int }),
        execute: ({ repository, workstream }) => sql`
          DELETE FROM workstream_mcp_servers WHERE repository = ${repository} AND workstream = ${workstream}`,
      });

      const addSelection = SqlSchema.void({
        Request: Schema.Struct({
          repository: Schema.String,
          workstream: Schema.Int,
          server: Schema.Int,
        }),
        execute: ({ repository, workstream, server }) => sql`
          INSERT INTO workstream_mcp_servers (repository, workstream, server)
          VALUES (${repository}, ${workstream}, ${server})`,
      });

      const openWorkstream = SqlSchema.findOneOption({
        Request: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
        Result: Schema.Struct({ repository: Schema.String }),
        execute: ({ repository, number }) => sql`
          SELECT repository FROM workstreams
          WHERE repository = ${repository} AND number = ${number} AND state = 'open'`,
      });

      const selectedServers = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, workstream: Schema.Int }),
        Result: ServerRow,
        execute: ({ repository, workstream }) => sql`
          SELECT s.* FROM mcp_servers s
          JOIN workstream_mcp_servers w ON w.server = s.id
          WHERE w.repository = ${repository} AND w.workstream = ${workstream}
          ORDER BY s.name`,
      });

      const row = Effect.fn("McpServers.row")(function* (input: ServerInput) {
        const now = yield* DateTime.now;
        const http = input.kind === "http";
        return {
          name: input.name,
          kind: input.kind,
          url: http ? input.url : "",
          headers: JSON.stringify(http ? input.headers : []),
          command: http ? "" : input.command,
          args: JSON.stringify(http ? [] : input.args),
          env: JSON.stringify(http ? [] : input.env),
          updated_at: DateTime.formatIso(now),
        };
      });

      const checkName = Effect.fn("McpServers.checkName")(function* (
        organization: string,
        id: number,
        name: string,
      ) {
        const others = yield* namesOf({ organization, id });
        if (others.some((other) => other.name === name)) {
          return yield* new McpNameTaken({
            error: "another MCP server of the organization has this name",
          });
        }
      });

      const list = Effect.fn("McpServers.list")(function* (organization: string) {
        const servers = yield* listServers(organization);
        const states = yield* listStates(organization);
        return servers.map((server) => withState(server, states));
      }, Effect.catchTags(toDatabaseError));

      const add = Effect.fn("McpServers.add")(function* (organization: string, input: ServerInput) {
        const refused = checkServer(input, undefined);
        if (refused !== undefined) {
          return yield* refused;
        }
        const stored = yield* row(input);
        const added = yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* checkName(organization, 0, input.name);
            return yield* required(insertServer({ organization, ...stored }));
          }),
        );
        yield* goSocket.publishWorkstreams;
        return {
          server: { ...added, ...oauthState(undefined) },
          record: serverRecord("added", added.name, organization),
        };
      }, Effect.catchTags(toDatabaseError));

      const update = Effect.fn("McpServers.update")(function* (
        organization: string,
        id: number,
        input: ServerInput,
      ) {
        const updated = yield* sql.withTransaction(
          Effect.gen(function* () {
            const old = yield* findServer({ id, organization });
            if (old._tag === "None") {
              return yield* noServer();
            }
            const refused = checkServer(input, old.value);
            if (refused !== undefined) {
              return yield* refused;
            }
            yield* checkName(organization, id, input.name);
            const kept =
              input.kind === "http"
                ? { ...input, headers: keepSecrets(input.headers, old.value.headers) }
                : { ...input, env: keepSecrets(input.env, old.value.env) };
            const stored = yield* row(kept);
            const changed = yield* required(updateServer({ organization, id, ...stored }));
            if (changed.url !== old.value.url || hasAuthorizationHeader(changed.headers)) {
              yield* deleteState(id);
              return { ...changed, ...oauthState(undefined) };
            }
            const state = yield* findState(id);
            return { ...changed, ...oauthState(Option.getOrUndefined(state)) };
          }),
        );
        yield* goSocket.publishWorkstreams;
        return { server: updated, record: serverRecord("changed", updated.name, organization) };
      }, Effect.catchTags(toDatabaseError));

      const remove = Effect.fn("McpServers.remove")(function* (organization: string, id: number) {
        const found = yield* findServer({ id, organization });
        if (found._tag === "None") {
          return yield* noServer();
        }
        yield* deleteServer({ id, organization });
        yield* goSocket.publishWorkstreams;
        return serverRecord("deleted", found.value.name, organization);
      }, Effect.catchTags(toDatabaseError));

      const selectForWorkstream = Effect.fn("McpServers.selectForWorkstream")(function* (
        repository: string,
        workstream: number,
        requested: ReadonlyArray<number>,
      ) {
        const open = yield* openWorkstream({ repository, number: workstream });
        if (open._tag === "None") {
          return yield* new McpNotFound({ error: "The issue is not an open Workstream." });
        }
        const canonical = open.value.repository;
        const organization = canonical.split("/")[0] ?? "";
        const ids = [...new Set(requested)].toSorted((a, b) => a - b);
        const names = yield* sql.withTransaction(
          Effect.gen(function* () {
            const found: Array<string> = [];
            for (const id of ids) {
              const server = yield* findServer({ id, organization });
              if (server._tag === "None") {
                return yield* refuse(`The organization ${organization} has no MCP server ${id}.`);
              }
              found.push(server.value.name);
            }
            yield* clearSelection({ repository: canonical, workstream });
            yield* Effect.forEach(
              ids,
              (server) => addSelection({ repository: canonical, workstream, server }),
              { discard: true },
            );
            return found;
          }),
        );
        yield* goSocket.publishWorkstreams;
        const chats = [{ organization, repository: canonical, workstream }];
        if (names.length === 0) {
          return {
            text: "You cleared the MCP servers of the Workstream.",
            chats,
            links: [],
          };
        }
        return {
          text: `You set the MCP servers of the Workstream to ${names.join(", ")}.`,
          chats,
          links: names.map(link),
        };
      }, Effect.catchTags(toDatabaseError));

      const selected = Effect.fn("McpServers.selected")(function* (
        repository: string,
        workstream: number,
      ) {
        const servers = yield* selectedServers({ repository, workstream });
        return servers.toSorted((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));
      }, Effect.catchTags(toDatabaseError));

      return McpServers.of({ list, add, update, remove, selectForWorkstream, selected });
    }),
  );
}
