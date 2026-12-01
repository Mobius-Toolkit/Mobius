import { Effect, Schema } from "effect";
import { Command } from "foldkit";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Api } from "server/api";
import { failureOf, unavailable, unreadable } from "@/lib/apiFailure";
import { Message } from "./message";

export const FetchVoice = Command.define("FetchVoice", {
  messages: [Message.VoiceLoaded, Message.LoginRequired, Message.LoadFailed],
  execute: HttpApiClient.make(Api).pipe(
    Effect.flatMap((client) => client.voice.getLanguage()),
    Effect.map((res) => Message.VoiceLoaded({ voice: res.data })),
    Effect.catchTags({
      BadRequest: (error) => Effect.succeed(Message.LoadFailed({ error: error.error })),
      HttpClientError: (error) =>
        failureOf(error).pipe(
          Effect.map(({ status, error: text }) =>
            status === 401
              ? Message.LoginRequired()
              : Message.LoadFailed({ error: text || unavailable(status) }),
          ),
        ),
      SchemaError: () => Effect.succeed(Message.LoadFailed({ error: unreadable })),
    }),
    Effect.provide(FetchHttpClient.layer),
  ),
});

export const SaveLanguage = Command.define("SaveLanguage", {
  args: { code: Schema.String },
  messages: [Message.LanguageSaved, Message.LoginRequired, Message.SaveFailed],
  execute: ({ code }) =>
    HttpApiClient.make(Api).pipe(
      Effect.flatMap((client) => client.voice.setLanguage({ payload: { language: code } })),
      Effect.map((res) => Message.LanguageSaved({ voice: res.data })),
      Effect.catchTags({
        BadRequest: (error) => Effect.succeed(Message.SaveFailed({ error: error.error })),
        UnknownLanguage: (error) => Effect.succeed(Message.SaveFailed({ error: error.error })),
        DatabaseError: () =>
          Effect.succeed(Message.SaveFailed({ error: "The server cannot save the language." })),
        HttpClientError: (error) =>
          failureOf(error).pipe(
            Effect.map(({ status, error: text }) =>
              status === 401
                ? Message.LoginRequired()
                : Message.SaveFailed({ error: text || unavailable(status) }),
            ),
          ),
        SchemaError: () => Effect.succeed(Message.SaveFailed({ error: unreadable })),
      }),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const RequestLogin = Command.define("RequestLogin", {
  messages: [Message.CompletedRequestLogin],
  execute: Effect.sync(() => {
    window.dispatchEvent(new CustomEvent("mobius:login"));
  }).pipe(Effect.as(Message.CompletedRequestLogin())),
});
