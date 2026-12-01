import { Effect, Schema } from "effect";
import { Command } from "foldkit";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Api } from "server/api";
import { failureOf, unavailable, unreadable } from "@/lib/apiFailure";
import { Message } from "./message";

export const FetchDevices = Command.define("FetchDevices", {
  messages: [Message.DevicesLoaded, Message.LoginRequired, Message.LoadFailed],
  execute: HttpApiClient.make(Api).pipe(
    Effect.flatMap((client) => client.devices.devices()),
    Effect.map((res) => Message.DevicesLoaded({ devices: res.data })),
    Effect.catchTags({
      BadRequest: (error) => Effect.succeed(Message.LoadFailed({ error: error.error })),
      DatabaseError: () =>
        Effect.succeed(Message.LoadFailed({ error: "The server cannot read the devices." })),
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

export const LogOut = Command.define("LogOut", {
  args: { id: Schema.Number },
  messages: [Message.LoggedOut, Message.LogOutLoginRequired, Message.LogOutFailed],
  execute: ({ id }) =>
    HttpApiClient.make(Api).pipe(
      Effect.flatMap((client) => client.devices.logout({ params: { id } })),
      Effect.map(() => Message.LoggedOut({ id })),
      Effect.catchTags({
        BadRequest: (error) => Effect.succeed(Message.LogOutFailed({ id, error: error.error })),
        DatabaseError: () =>
          Effect.succeed(Message.LogOutFailed({ id, error: "The server cannot log out." })),
        HttpClientError: (error) =>
          failureOf(error).pipe(
            Effect.map(({ status, error: text }) =>
              status === 401
                ? Message.LogOutLoginRequired({ id })
                : Message.LogOutFailed({ id, error: text || unavailable(status) }),
            ),
          ),
        SchemaError: () => Effect.succeed(Message.LogOutFailed({ id, error: unreadable })),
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
