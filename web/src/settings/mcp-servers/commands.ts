import { Effect, Schema } from "effect";
import { Command } from "foldkit";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Api } from "server/api";
import { mcpFailures } from "@/lib/mcpFailure";
import { pushUrl } from "@/lib/navigation";
import { showNotice, showRecord } from "@/lib/notice";
import { Message } from "./message";
import { Body } from "./schemas";

const bodyOf = (body: Body) => ({
  ...body,
  args: [...body.args],
  headers: [...body.headers],
  env: [...body.env],
});

const client = HttpApiClient.make(Api).pipe(Effect.map((api) => api.mcpServers));

export const FetchServers = Command.define("FetchServers", {
  args: { organization: Schema.String },
  messages: [Message.ServersLoaded, Message.LoginRequired, Message.ServersFailed],
  execute: ({ organization }) =>
    client.pipe(
      Effect.flatMap((api) => api.listMcpServers({ params: { organization } })),
      Effect.map((res) => Message.ServersLoaded({ servers: res.data })),
      Effect.catchTags(
        mcpFailures(
          () => Message.LoginRequired(),
          (error) => Message.ServersFailed({ error }),
          "The server cannot read the MCP servers.",
        ),
      ),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const AddServer = Command.define("AddServer", {
  args: { organization: Schema.String, body: Body },
  messages: [Message.ServerSaved, Message.SheetLoginRequired, Message.SaveFailed],
  execute: ({ organization, body }) =>
    client.pipe(
      Effect.flatMap((api) =>
        api.addMcpServer({ params: { organization }, payload: bodyOf(body) }),
      ),
      Effect.map((res) => {
        showRecord(res.record);
        return Message.ServerSaved({ server: res.data });
      }),
      Effect.catchTags(
        mcpFailures(
          () => Message.SheetLoginRequired(),
          (error) => Message.SaveFailed({ error }),
          "The server cannot save the MCP server.",
        ),
      ),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const ChangeServer = Command.define("ChangeServer", {
  args: { organization: Schema.String, id: Schema.Number, body: Body },
  messages: [Message.ServerSaved, Message.SheetLoginRequired, Message.SaveFailed],
  execute: ({ organization, id, body }) =>
    client.pipe(
      Effect.flatMap((api) =>
        api.changeMcpServer({ params: { organization, id }, payload: bodyOf(body) }),
      ),
      Effect.map((res) => {
        showRecord(res.record);
        return Message.ServerSaved({ server: res.data });
      }),
      Effect.catchTags(
        mcpFailures(
          () => Message.SheetLoginRequired(),
          (error) => Message.SaveFailed({ error }),
          "The server cannot save the MCP server.",
        ),
      ),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const DeleteServer = Command.define("DeleteServer", {
  args: { organization: Schema.String, id: Schema.Number },
  messages: [Message.ServerDeleted, Message.SheetLoginRequired, Message.DeleteFailed],
  execute: ({ organization, id }) =>
    client.pipe(
      Effect.flatMap((api) => api.deleteMcpServer({ params: { organization, id } })),
      Effect.map((res) => {
        showRecord(res.record);
        return Message.ServerDeleted({ id });
      }),
      Effect.catchTags(
        mcpFailures(
          () => Message.SheetLoginRequired(),
          (error) => Message.DeleteFailed({ error }),
          "The server cannot delete the MCP server.",
        ),
      ),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const StartOAuth = Command.define("StartOAuth", {
  args: {
    organization: Schema.String,
    id: Schema.Number,
    clientId: Schema.String,
    clientSecret: Schema.String,
  },
  messages: [Message.OAuthStarted, Message.SheetLoginRequired, Message.OAuthFailed],
  execute: ({ organization, id, clientId, clientSecret }) =>
    client.pipe(
      Effect.flatMap((api) =>
        api.startMcpOAuth({ params: { organization, id }, payload: { clientId, clientSecret } }),
      ),
      Effect.map((res) => Message.OAuthStarted({ url: res.data.url })),
      Effect.catchTags(
        mcpFailures(
          () => Message.SheetLoginRequired(),
          (error) => Message.OAuthFailed({ error }),
          "The server cannot start the connection.",
        ),
      ),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const DisconnectOAuth = Command.define("DisconnectOAuth", {
  args: { organization: Schema.String, id: Schema.Number },
  messages: [Message.OAuthDisconnected, Message.SheetLoginRequired, Message.OAuthFailed],
  execute: ({ organization, id }) =>
    client.pipe(
      Effect.flatMap((api) => api.disconnectMcpOAuth({ params: { organization, id } })),
      Effect.map((res) => {
        showRecord(res.record);
        return Message.OAuthDisconnected({ id });
      }),
      Effect.catchTags(
        mcpFailures(
          () => Message.SheetLoginRequired(),
          (error) => Message.OAuthFailed({ error }),
          "The server cannot disconnect the MCP server.",
        ),
      ),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const Redirect = Command.define("Redirect", {
  args: { url: Schema.String },
  messages: [Message.CompletedRedirect],
  execute: ({ url }) =>
    Effect.sync(() => {
      window.location.assign(url);
      return Message.CompletedRedirect();
    }),
});

export const ShowNotice = Command.define("ShowNotice", {
  args: { text: Schema.String },
  messages: [Message.CompletedShowNotice],
  execute: ({ text }) =>
    Effect.sync(() => {
      showNotice(text);
      return Message.CompletedShowNotice();
    }),
});

export const Navigate = Command.define("Navigate", {
  args: { path: Schema.String },
  messages: [Message.CompletedNavigate],
  execute: ({ path }) => pushUrl(path).pipe(Effect.as(Message.CompletedNavigate())),
});

export const RequestLogin = Command.define("RequestLogin", {
  messages: [Message.CompletedRequestLogin],
  execute: Effect.sync(() => {
    window.dispatchEvent(new CustomEvent("mobius:login"));
  }).pipe(Effect.as(Message.CompletedRequestLogin())),
});
