import { Effect, Schema } from "effect";
import { Command } from "foldkit";
import { FetchHttpClient } from "effect/http";
import type { HttpClientError } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Api } from "server/api";
import { pushUrl } from "@/lib/navigation";
import { failureOf, unavailable, unreadable } from "@/lib/apiFailure";
import { showRecord } from "@/lib/notice";
import { Message } from "./message";

const place = { owner: Schema.String, name: Schema.String, file: Schema.String };

const memoryApi = HttpApiClient.make(Api).pipe(Effect.map((api) => api.memory));

type Reason = { readonly error: string };

const readFailures = <Login, Failed>(login: () => Login, failed: (error: string) => Failed) => ({
  BadRequest: (error: Reason) => Effect.succeed(failed(error.error)),
  MemoryNotFound: (error: Reason) => Effect.succeed(failed(error.error)),
  DatabaseError: () => Effect.succeed(failed("The server cannot read or write the memory.")),
  HttpClientError: (error: HttpClientError.HttpClientError) =>
    failureOf(error).pipe(
      Effect.map(({ status, error: text }) =>
        status === 401 ? login() : failed(text || unavailable(status)),
      ),
    ),
  SchemaError: () => Effect.succeed(failed(unreadable)),
});

const revertFailures = <Login, Failed>(login: () => Login, failed: (error: string) => Failed) => ({
  ...readFailures(login, failed),
  MemoryConflict: (error: Reason) => Effect.succeed(failed(error.error)),
});

const saveFailures = <Login, Failed>(login: () => Login, failed: (error: string) => Failed) => ({
  ...revertFailures(login, failed),
  MemoryTooLong: (error: Reason) => Effect.succeed(failed(error.error)),
});

export const FetchFiles = Command.define("FetchFiles", {
  args: { owner: Schema.String, name: Schema.String },
  messages: [Message.FilesLoaded, Message.LoginRequired, Message.FilesFailed],
  execute: ({ owner, name }) =>
    memoryApi.pipe(
      Effect.flatMap((api) => api.listMemoryFiles({ params: { owner, name } })),
      Effect.map((res) => Message.FilesLoaded({ files: res.data })),
      Effect.catchTags(
        readFailures(
          () => Message.LoginRequired(),
          (error) => Message.FilesFailed({ error }),
        ),
      ),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const FetchVersions = Command.define("FetchVersions", {
  args: place,
  messages: [Message.VersionsLoaded, Message.LoginRequired, Message.VersionsFailed],
  execute: ({ owner, name, file }) =>
    memoryApi.pipe(
      Effect.flatMap((api) => api.listMemoryVersions({ params: { owner, name, file }, query: {} })),
      Effect.map((res) =>
        Message.VersionsLoaded({ versions: res.data.versions, older: res.data.older }),
      ),
      Effect.catchTags(
        readFailures(
          () => Message.LoginRequired(),
          (error) => Message.VersionsFailed({ error }),
        ),
      ),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const FetchOlder = Command.define("FetchOlder", {
  args: { ...place, before: Schema.Number },
  messages: [Message.OlderLoaded, Message.LoginRequired, Message.OlderFailed],
  execute: ({ owner, name, file, before }) =>
    memoryApi.pipe(
      Effect.flatMap((api) =>
        api.listMemoryVersions({ params: { owner, name, file }, query: { before } }),
      ),
      Effect.map((res) =>
        Message.OlderLoaded({ versions: res.data.versions, older: res.data.older }),
      ),
      Effect.catchTags(
        readFailures(
          () => Message.LoginRequired(),
          (error) => Message.OlderFailed({ error }),
        ),
      ),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const SaveMemory = Command.define("SaveMemory", {
  args: { ...place, text: Schema.String, base: Schema.Number },
  messages: [Message.Saved, Message.SaveLoginRequired, Message.SaveFailed],
  execute: ({ owner, name, file, text, base }) =>
    memoryApi.pipe(
      Effect.flatMap((api) =>
        api.saveMemory({ params: { owner, name, file }, payload: { text, base_version: base } }),
      ),
      Effect.map((res) => {
        showRecord(res.record);
        return Message.Saved();
      }),
      Effect.catchTags(
        saveFailures(
          () => Message.SaveLoginRequired(),
          (error) => Message.SaveFailed({ error }),
        ),
      ),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const RevertMemory = Command.define("RevertMemory", {
  args: { ...place, id: Schema.Number },
  messages: [Message.Reverted, Message.RevertLoginRequired, Message.RevertFailed],
  execute: ({ owner, name, file, id }) =>
    memoryApi.pipe(
      Effect.flatMap((api) => api.revertMemory({ params: { owner, name, file, id } })),
      Effect.map((res) => {
        showRecord(res.record);
        return Message.Reverted();
      }),
      Effect.catchTags(
        revertFailures(
          () => Message.RevertLoginRequired(),
          (error) => Message.RevertFailed({ error }),
        ),
      ),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const RequestLogin = Command.define("RequestLogin", {
  messages: [Message.CompletedRequestLogin],
  execute: Effect.sync(() => {
    window.dispatchEvent(new CustomEvent("mobius:login"));
  }).pipe(Effect.as(Message.CompletedRequestLogin())),
});

export const Navigate = Command.define("Navigate", {
  args: { path: Schema.String },
  messages: [Message.CompletedNavigate],
  execute: ({ path }) => pushUrl(path).pipe(Effect.as(Message.CompletedNavigate())),
});
