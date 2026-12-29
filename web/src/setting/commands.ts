import { Effect, Match } from "effect";
import { Command } from "foldkit";
import { FetchHttpClient } from "effect/http";
import type { HttpClientError } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Api } from "server/api";
import { failureOf, unavailable, unreadable } from "@/lib/apiFailure";
import { showRecord } from "@/lib/notice";
import { Message } from "./message";
import { IssueSetting, Target } from "./schemas";

export const FetchHarnesses = Command.define("FetchHarnesses", {
  messages: [Message.HarnessesLoaded, Message.LoginRequired, Message.HarnessesFailed],
  execute: HttpApiClient.make(Api).pipe(
    Effect.flatMap((client) => client.harnesses.listHarnesses()),
    Effect.map((res) => Message.HarnessesLoaded({ harnesses: res.data })),
    Effect.catchTags({
      HttpClientError: (error) =>
        failureOf(error).pipe(
          Effect.map(({ status, error: text }) =>
            status === 401
              ? Message.LoginRequired()
              : Message.HarnessesFailed({ error: text || unavailable(status) }),
          ),
        ),
      SchemaError: () => Effect.succeed(Message.HarnessesFailed({ error: unreadable })),
    }),
    Effect.provide(FetchHttpClient.layer),
  ),
});

const client = HttpApiClient.make(Api).pipe(Effect.map((api) => api.issueSettings));

const failures = <Login, Failed>(login: () => Login, failed: (error: string) => Failed) => ({
  BadRequest: (error: { readonly error: string }) => Effect.succeed(failed(error.error)),
  IssueSettingConflict: (error: { readonly error: string }) => Effect.succeed(failed(error.error)),
  IssueSettingRefused: (error: { readonly error: string }) => Effect.succeed(failed(error.error)),
  DatabaseError: () => Effect.succeed(failed("The server cannot save the setting.")),
  HttpClientError: (error: HttpClientError.HttpClientError) =>
    failureOf(error).pipe(
      Effect.map(({ status, error: text }) =>
        status === 401 ? login() : failed(text || unavailable(status)),
      ),
    ),
  SchemaError: () => Effect.succeed(failed(unreadable)),
});

export const SaveSetting = Command.define("SaveSetting", {
  args: { target: Target, setting: IssueSetting },
  messages: [Message.Saved, Message.LoginRequired, Message.Failed],
  execute: ({ target, setting }) =>
    client.pipe(
      Effect.flatMap((api) => {
        const { owner, name, number } = target;
        const params = { owner, name, number };
        const payload = { ...setting };
        return Match.value(target).pipe(
          Match.tag("Task", () => api.setTaskImplementer({ params, payload })),
          Match.tag("Lead", () => api.setWorkstreamLead({ params, payload })),
          Match.tag("WorkstreamImplementer", () =>
            api.setWorkstreamImplementer({ params, payload }),
          ),
          Match.tag("Operator", () => api.setWorkstreamOperator({ params, payload })),
          Match.exhaustive,
        );
      }),
      Effect.map((res) => {
        showRecord(res.record);
        return Message.Saved({ setting });
      }),
      Effect.catchTags(
        failures(
          () => Message.LoginRequired(),
          (error) => Message.Failed({ error }),
        ),
      ),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const ClearSetting = Command.define("ClearSetting", {
  args: { target: Target },
  messages: [Message.Cleared, Message.LoginRequired, Message.Failed],
  execute: ({ target }) =>
    client.pipe(
      Effect.flatMap((api) => {
        const { owner, name, number } = target;
        const params = { owner, name, number };
        return Match.value(target).pipe(
          Match.tag("Task", () => api.clearTaskImplementer({ params })),
          Match.tag("Lead", () => api.clearWorkstreamLead({ params })),
          Match.tag("WorkstreamImplementer", () => api.clearWorkstreamImplementer({ params })),
          Match.tag("Operator", () => api.clearWorkstreamOperator({ params })),
          Match.exhaustive,
        );
      }),
      Effect.map((res) => {
        showRecord(res.record);
        return Message.Cleared();
      }),
      Effect.catchTags(
        failures(
          () => Message.LoginRequired(),
          (error) => Message.Failed({ error }),
        ),
      ),
      Effect.provide(FetchHttpClient.layer),
    ),
});
