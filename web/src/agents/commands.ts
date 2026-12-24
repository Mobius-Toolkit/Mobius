import { Effect, Match, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Command } from "foldkit";
import { Api } from "server/api";
import { failureOf, unavailable, unreadable } from "@/lib/apiFailure";
import { Message } from "./message";

const fetchAgents = HttpApiClient.make(Api).pipe(
  Effect.flatMap((client) => client.agents.listActiveAgents()),
  Effect.map((res) => res.data),
  Effect.provide(FetchHttpClient.layer),
);

export const FetchAgents = Command.define("FetchAgents", {
  args: { request: Schema.Number },
  messages: [Message.AgentsLoaded, Message.LoginRequired, Message.LoadFailed],
  execute: ({ request }) =>
    fetchAgents.pipe(
      Effect.map((agents) => Message.AgentsLoaded({ request, agents })),
      Effect.catch((error) =>
        Match.value(error).pipe(
          Match.tagsExhaustive({
            AgentsFailed: ({ error: text }) =>
              Effect.succeed(Message.LoadFailed({ request, error: text })),
            DatabaseError: () =>
              Effect.succeed(
                Message.LoadFailed({ request, error: "The server cannot read the agents." }),
              ),
            BadRequest: ({ error: text }) =>
              Effect.succeed(Message.LoadFailed({ request, error: text })),
            SchemaError: () => Effect.succeed(Message.LoadFailed({ request, error: unreadable })),
            HttpClientError: (httpError) =>
              failureOf(httpError).pipe(
                Effect.map(({ status, error: text }) =>
                  status === 401
                    ? Message.LoginRequired()
                    : Message.LoadFailed({ request, error: text || unavailable(status) }),
                ),
              ),
          }),
        ),
      ),
    ),
});

export const RequestLogin = Command.define("RequestLogin", {
  messages: [Message.CompletedRequestLogin],
  execute: Effect.sync(() => {
    window.dispatchEvent(new CustomEvent("mobius:login"));
  }).pipe(Effect.as(Message.CompletedRequestLogin())),
});

export const ReportTitle = Command.define("ReportTitle", {
  args: { title: Schema.String },
  messages: [Message.CompletedReportTitle],
  execute: () => Effect.succeed(Message.CompletedReportTitle()),
});
