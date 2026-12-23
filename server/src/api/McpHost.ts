import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

export const McpCaller = Schema.Struct({
  session: Schema.String,
  role: Schema.String,
  hasGhToken: Schema.Boolean,
});

export const OpenPorts = Schema.Struct({
  key: Schema.optional(Schema.String),
});

export const KeyResponse = Schema.Struct({
  key: Schema.String,
});

export const ListedResponse = Schema.Struct({
  version: Schema.String,
});

export class McpKeyNotFound extends Schema.TaggedError<McpKeyNotFound>()(
  "McpKeyNotFound",
  { error: Schema.String },
  { httpApiStatus: 404 },
) {}

export class McpHostFailed extends Schema.TaggedError<McpHostFailed>()(
  "McpHostFailed",
  { error: Schema.String },
  { httpApiStatus: 502 },
) {}

const keyParam = { key: Schema.String };
const empty = Schema.Struct({});
const rawResponse = Schema.Void;

export class McpHostApiGroup extends HttpApiGroup.make("mcpHost").add(
  HttpApiEndpoint.post("mcpPost", "/mcp/:key", { params: keyParam, success: rawResponse }),
  HttpApiEndpoint.get("mcpGet", "/mcp/:key", { params: keyParam, success: rawResponse }),
  HttpApiEndpoint.put("mcpPut", "/mcp/:key", { params: keyParam, success: rawResponse }),
  HttpApiEndpoint.patch("mcpPatch", "/mcp/:key", { params: keyParam, success: rawResponse }),
  HttpApiEndpoint.delete("mcpDelete", "/mcp/:key", { params: keyParam, success: rawResponse }),
  HttpApiEndpoint.options("mcpOptions", "/mcp/:key", { params: keyParam, success: rawResponse }),
  HttpApiEndpoint.get("ghToken", "/gh-token/:key", { params: keyParam, success: rawResponse }),
  HttpApiEndpoint.post("ports", "/ports/:key", { params: keyParam, success: rawResponse }),
  HttpApiEndpoint.post("openPorts", "/internal/ports", {
    payload: OpenPorts,
    success: KeyResponse,
  }),
  HttpApiEndpoint.delete("closePorts", "/internal/ports/:key", {
    params: keyParam,
    success: empty,
  }),
  HttpApiEndpoint.post("openMcpKey", "/internal/mcp/keys", {
    payload: McpCaller,
    success: KeyResponse,
    error: McpHostFailed,
  }),
  HttpApiEndpoint.post("setMcpCaller", "/internal/mcp/keys/:key/caller", {
    params: keyParam,
    payload: McpCaller,
    success: empty,
  }),
  HttpApiEndpoint.get("mcpListed", "/internal/mcp/keys/:key/listed", {
    params: keyParam,
    success: ListedResponse,
    error: McpKeyNotFound,
  }),
  HttpApiEndpoint.delete("closeMcpKey", "/internal/mcp/keys/:key", {
    params: keyParam,
    success: empty,
  }),
) {}
