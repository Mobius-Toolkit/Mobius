import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { GoSocket } from "../GoSocket.ts";
import { McpOAuth } from "../McpOAuth.ts";
import { McpServers } from "../McpServers.ts";
import type { OwnerRecord } from "../McpServers.ts";
import { Api } from "./Api.ts";

const callbackPage = "/settings/mcp-servers";

export const McpServersHandlers = HttpApiBuilder.group(
  Api,
  "mcpServers",
  Effect.fn(function* (handlers) {
    const servers = yield* McpServers;
    const oauth = yield* McpOAuth;
    const goSocket = yield* GoSocket;

    const withRecord = <A>(data: A, record: OwnerRecord) =>
      goSocket.record(record).pipe(Effect.as({ data, record: record.text }));

    const recordOnly = (record: OwnerRecord) =>
      goSocket.record(record).pipe(Effect.as({ record: record.text }));

    return handlers
      .handle("listMcpServers", ({ params }) =>
        servers.list(params.organization).pipe(Effect.map((data) => ({ data }))),
      )
      .handle("addMcpServer", ({ params, payload }) =>
        servers
          .add(params.organization, payload)
          .pipe(Effect.flatMap(({ server, record }) => withRecord(server, record))),
      )
      .handle("changeMcpServer", ({ params, payload }) =>
        servers
          .update(params.organization, params.id, payload)
          .pipe(Effect.flatMap(({ server, record }) => withRecord(server, record))),
      )
      .handle("deleteMcpServer", ({ params }) =>
        servers.remove(params.organization, params.id).pipe(Effect.flatMap(recordOnly)),
      )
      .handle("startMcpOAuth", ({ params, payload }) =>
        oauth
          .start(params.organization, params.id, payload.clientId, payload.clientSecret)
          .pipe(Effect.map((url) => ({ data: { url } }))),
      )
      .handle("disconnectMcpOAuth", ({ params }) =>
        oauth.disconnect(params.organization, params.id).pipe(Effect.flatMap(recordOnly)),
      )
      .handle("setWorkstreamMcpServers", ({ params, payload }) =>
        servers
          .selectForWorkstream(`${params.owner}/${params.name}`, params.number, payload.ids)
          .pipe(Effect.flatMap(recordOnly)),
      )
      .handleRaw("mcpOAuthCallback", ({ query }) =>
        oauth.finish(query.code ?? "", query.state ?? "", query.iss ?? "", query.error ?? "").pipe(
          Effect.flatMap(({ server, record }) =>
            goSocket.record(record).pipe(Effect.as({ oauth: "connected", server: String(server) })),
          ),
          Effect.catchTag("McpFlowFailed", (failed) =>
            Effect.succeed({
              oauth: "failed",
              reason: failed.error,
              ...(failed.server === 0 ? {} : { server: String(failed.server) }),
            }),
          ),
          Effect.map((fields) => {
            const search = new URLSearchParams(fields);
            search.sort();
            return HttpServerResponse.redirect(`${callbackPage}?${search.toString()}`, {
              status: 303,
            });
          }),
        ),
      )
      .handle("mcpOAuthClient", () => oauth.clientDocument);
  }),
);

export const OperatorServersHandlers = HttpApiBuilder.group(
  Api,
  "operatorServers",
  Effect.fn(function* (handlers) {
    const servers = yield* McpServers;
    const oauth = yield* McpOAuth;

    return handlers.handle("operatorMcpServers", ({ payload }) =>
      servers.selected(payload.repository, payload.workstream).pipe(
        Effect.flatMap(oauth.withTokens),
        Effect.map((selected) => ({
          servers: selected.map((server) => ({
            name: server.name,
            kind: server.kind,
            url: server.url,
            headers: server.headers,
            command: server.command,
            args: server.args,
            env: server.env,
          })),
        })),
      ),
    );
  }),
);
