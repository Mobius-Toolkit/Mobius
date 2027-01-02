import { Effect, Schema } from "effect";
import { Command } from "foldkit";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Api } from "server/api";
import { failureOf, unavailable, unreadable } from "@/lib/apiFailure";
import { mcpFailures } from "@/lib/mcpFailure";
import { showRecord } from "@/lib/notice";
import { workstreamFailures } from "@/lib/workstreamFailure";
import { Message } from "./message";

const Workstream = { owner: Schema.String, name: Schema.String, number: Schema.Number };

export const FetchDetails = Command.define("FetchDetails", {
  args: Workstream,
  messages: [Message.DetailsLoaded, Message.LoginRequired, Message.LoadFailed],
  execute: ({ owner, name, number }) =>
    HttpApiClient.make(Api).pipe(
      Effect.flatMap((api) =>
        api.workstreamRoutes.getWorkstreamDetails({
          params: { owner, name, number },
        }),
      ),
      Effect.map((res) => Message.DetailsLoaded({ details: res.data })),
      Effect.catchTags(
        workstreamFailures(
          () => Message.LoginRequired(),
          (error) => Message.LoadFailed({ error }),
          "The server cannot read the Workstream.",
        ),
      ),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const FetchRoles = Command.define("FetchRoles", {
  messages: [Message.RolesLoaded, Message.LoadFailed],
  execute: HttpApiClient.make(Api).pipe(
    Effect.flatMap((api) => api.roles.listRoles()),
    Effect.map((res) => Message.RolesLoaded({ roles: res.data })),
    Effect.catchTags({
      BadRequest: (error) => Effect.succeed(Message.LoadFailed({ error: error.error })),
      DatabaseError: () =>
        Effect.succeed(Message.LoadFailed({ error: "The server cannot read the Roles." })),
      HttpClientError: (error) =>
        failureOf(error).pipe(
          Effect.map(({ status, error: text }) =>
            Message.LoadFailed({ error: text || unavailable(status) }),
          ),
        ),
      SchemaError: () => Effect.succeed(Message.LoadFailed({ error: unreadable })),
    }),
    Effect.provide(FetchHttpClient.layer),
  ),
});

export const FetchMcpServers = Command.define("FetchMcpServers", {
  args: { organization: Schema.String },
  messages: [Message.McpServersLoaded, Message.LoginRequired, Message.LoadFailed],
  execute: ({ organization }) =>
    HttpApiClient.make(Api).pipe(
      Effect.flatMap((api) => api.mcpServers.listMcpServers({ params: { organization } })),
      Effect.map((res) => Message.McpServersLoaded({ servers: res.data })),
      Effect.catchTags(
        mcpFailures(
          () => Message.LoginRequired(),
          (error) => Message.LoadFailed({ error }),
          "The server cannot read the MCP servers.",
        ),
      ),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const SetMcpServers = Command.define("SetMcpServers", {
  args: { ...Workstream, ids: Schema.Array(Schema.Number) },
  messages: [Message.McpServersSaved, Message.LoginRequired, Message.McpServersFailed],
  execute: ({ owner, name, number, ids }) =>
    HttpApiClient.make(Api).pipe(
      Effect.flatMap((api) =>
        api.mcpServers.setWorkstreamMcpServers({
          params: { owner, name, number },
          payload: { ids: [...ids] },
        }),
      ),
      Effect.map((res) => {
        showRecord(res.record);
        return Message.McpServersSaved({ ids });
      }),
      Effect.catchTags(
        mcpFailures(
          () => Message.LoginRequired(),
          (error) => Message.McpServersFailed({ error }),
          "The server cannot save the MCP servers.",
        ),
      ),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const SetEvergreen = Command.define("SetEvergreen", {
  args: { ...Workstream, on: Schema.Boolean },
  messages: [Message.EvergreenChanged, Message.LoginRequired, Message.EvergreenFailed],
  execute: ({ owner, name, number, on }) =>
    HttpApiClient.make(Api).pipe(
      Effect.flatMap((api) =>
        api.workstreamRoutes.setEvergreen({ params: { owner, name, number }, payload: { on } }),
      ),
      Effect.map((res) => {
        showRecord(res.record);
        return Message.EvergreenChanged({ on });
      }),
      Effect.catchTags(
        workstreamFailures(
          () => Message.LoginRequired(),
          (error) => Message.EvergreenFailed({ error }),
          "The server cannot set Evergreen.",
        ),
      ),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const FetchClosure = Command.define("FetchClosure", {
  args: Workstream,
  messages: [Message.ClosureLoaded, Message.LoginRequired, Message.ClosureFailed],
  execute: ({ owner, name, number }) =>
    HttpApiClient.make(Api).pipe(
      Effect.flatMap((api) =>
        api.workstreamRoutes.workstreamClosure({ params: { owner, name, number } }),
      ),
      Effect.map((res) => Message.ClosureLoaded({ items: res.data })),
      Effect.catchTags(
        workstreamFailures(
          () => Message.LoginRequired(),
          (error) => Message.ClosureFailed({ error }),
          "The server cannot read the items of the close.",
        ),
      ),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const CloseWorkstream = Command.define("CloseWorkstream", {
  args: Workstream,
  messages: [Message.WorkstreamClosed, Message.CloseFailed],
  execute: ({ owner, name, number }) =>
    HttpApiClient.make(Api).pipe(
      Effect.flatMap((api) =>
        api.workstreamRoutes.closeWorkstream({ params: { owner, name, number } }),
      ),
      Effect.map((res) => {
        showRecord(res.record);
        return Message.WorkstreamClosed();
      }),
      Effect.catchTags(
        workstreamFailures(
          undefined,
          (error) => Message.CloseFailed({ error }),
          "The server cannot close the Workstream.",
        ),
      ),
      Effect.provide(FetchHttpClient.layer),
    ),
});
