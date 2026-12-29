import { Effect, Schema } from "effect";
import { Command } from "foldkit";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Api } from "server/api";
import {
  closeWorkstream,
  getWorkstreamDetails,
  setEvergreen,
  workstreamClosure,
} from "@/api/api.gen";
import { failureOf, unavailable, unreadable } from "@/lib/apiFailure";
import { answer, request } from "@/lib/effects";
import { mcpFailures } from "@/lib/mcpFailure";
import { showRecord } from "@/lib/notice";
import { Message } from "./message";

const Workstream = { owner: Schema.String, name: Schema.String, number: Schema.Number };

export const FetchDetails = Command.define("FetchDetails", {
  args: Workstream,
  messages: [Message.DetailsLoaded, Message.LoginRequired, Message.LoadFailed],
  execute: ({ owner, name, number }) =>
    request(() => getWorkstreamDetails(owner, name, number)).pipe(
      Effect.map((res) => {
        if (res.status === 401) {
          return Message.LoginRequired();
        }
        if (res.status !== 200) {
          return Message.LoadFailed({ error: res.data.error });
        }
        return Message.DetailsLoaded({ details: res.data.data });
      }),
      Effect.catchTag("RequestFailed", (error) =>
        Effect.succeed(Message.LoadFailed({ error: error.message })),
      ),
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
    answer(() => setEvergreen(owner, name, number, { on }), {
      done: () => Message.EvergreenChanged({ on }),
      login: Message.LoginRequired,
      failed: (error) => Message.EvergreenFailed({ error }),
    }),
});

export const FetchClosure = Command.define("FetchClosure", {
  args: Workstream,
  messages: [Message.ClosureLoaded, Message.LoginRequired, Message.ClosureFailed],
  execute: ({ owner, name, number }) =>
    request(() => workstreamClosure(owner, name, number)).pipe(
      Effect.map((res) => {
        if (res.status === 401) {
          return Message.LoginRequired();
        }
        if (res.status !== 200) {
          return Message.ClosureFailed({ error: res.data.error });
        }
        return Message.ClosureLoaded({ items: res.data.data });
      }),
      Effect.catchTag("RequestFailed", (error) =>
        Effect.succeed(Message.ClosureFailed({ error: error.message })),
      ),
    ),
});

export const CloseWorkstream = Command.define("CloseWorkstream", {
  args: Workstream,
  messages: [Message.WorkstreamClosed, Message.CloseFailed],
  execute: ({ owner, name, number }) =>
    answer(() => closeWorkstream(owner, name, number), {
      done: () => Message.WorkstreamClosed(),
      failed: (error) => Message.CloseFailed({ error }),
    }),
});
