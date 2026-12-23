import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { McpHost } from "../McpHost.ts";
import { Api } from "./Api.ts";

export const McpHostHandlers = HttpApiBuilder.group(
  Api,
  "mcpHost",
  Effect.fn(function* (handlers) {
    const mcpHost = yield* McpHost;

    return handlers
      .handleRaw("mcpPost", ({ params }) => mcpHost.handleMcp(params.key))
      .handleRaw("mcpGet", ({ params }) => mcpHost.handleMcp(params.key))
      .handleRaw("mcpPut", ({ params }) => mcpHost.handleMcp(params.key))
      .handleRaw("mcpPatch", ({ params }) => mcpHost.handleMcp(params.key))
      .handleRaw("mcpDelete", ({ params }) => mcpHost.handleMcp(params.key))
      .handleRaw("mcpOptions", ({ params }) => mcpHost.handleMcp(params.key))
      .handleRaw("ghToken", ({ params }) => mcpHost.handleGhToken(params.key))
      .handleRaw("ports", ({ params }) => mcpHost.handlePorts(params.key))
      .handle("openPorts", ({ payload }) =>
        mcpHost.openPorts(payload.key).pipe(Effect.map((key) => ({ key }))),
      )
      .handle("closePorts", ({ params }) => mcpHost.closeKey(params.key).pipe(Effect.as({})))
      .handle("openMcpKey", ({ payload }) =>
        mcpHost.openKey(payload).pipe(Effect.map((key) => ({ key }))),
      )
      .handle("setMcpCaller", ({ params, payload }) =>
        mcpHost.setCaller(params.key, payload).pipe(Effect.as({})),
      )
      .handle("mcpListed", ({ params }) =>
        mcpHost.waitListed(params.key).pipe(Effect.map((version) => ({ version }))),
      )
      .handle("closeMcpKey", ({ params }) => mcpHost.closeKey(params.key).pipe(Effect.as({})));
  }),
);
