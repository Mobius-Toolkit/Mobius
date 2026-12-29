import { Effect, Schema } from "effect";
import { Command } from "foldkit";
import { FetchHttpClient } from "effect/http";
import type { HttpClientError } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Api } from "server/api";
import { failureOf, unavailable, unreadable } from "@/lib/apiFailure";
import { showRecord } from "@/lib/notice";
import { RoleName } from "../schemas";
import { Message } from "./message";

const isRoleName = Schema.is(RoleName);

const rolesApi = HttpApiClient.make(Api).pipe(Effect.map((api) => api.roles));

const failures = <Login, Failed>(login: () => Login, failed: (error: string) => Failed) => ({
  BadRequest: (error: { readonly error: string }) => Effect.succeed(failed(error.error)),
  RoleNotFound: (error: { readonly error: string }) => Effect.succeed(failed(error.error)),
  RoleRefused: (error: { readonly error: string }) => Effect.succeed(failed(error.error)),
  DatabaseError: () => Effect.succeed(failed("The server cannot save the Role.")),
  HttpClientError: (error: HttpClientError.HttpClientError) =>
    failureOf(error).pipe(
      Effect.map(({ status, error: text }) =>
        status === 401 ? login() : failed(text || unavailable(status)),
      ),
    ),
  SchemaError: () => Effect.succeed(failed(unreadable)),
});

export const FetchRoles = Command.define("FetchRoles", {
  messages: [Message.RolesLoaded, Message.LoginRequired, Message.RolesFailed],
  execute: rolesApi.pipe(
    Effect.flatMap((api) => api.listRoles()),
    Effect.map((res) =>
      Message.RolesLoaded({
        roles: res.data.flatMap((role) =>
          isRoleName(role.role) ? [{ ...role, role: role.role }] : [],
        ),
      }),
    ),
    Effect.catchTags({
      BadRequest: (error) => Effect.succeed(Message.RolesFailed({ error: error.error })),
      DatabaseError: () =>
        Effect.succeed(Message.RolesFailed({ error: "The server cannot read the Roles." })),
      HttpClientError: (error) =>
        failureOf(error).pipe(
          Effect.map(({ status, error: text }) =>
            status === 401
              ? Message.LoginRequired()
              : Message.RolesFailed({ error: text || unavailable(status) }),
          ),
        ),
      SchemaError: () => Effect.succeed(Message.RolesFailed({ error: unreadable })),
    }),
    Effect.provide(FetchHttpClient.layer),
  ),
});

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

const saveFailures = failures(
  () => Message.SaveLoginRequired(),
  (error) => Message.SaveFailed({ error }),
);

export const SaveRole = Command.define("SaveRole", {
  args: {
    role: RoleName,
    harness: Schema.String,
    model: Schema.String,
    effort: Schema.String,
    context: Schema.Number,
    max: Schema.Number,
  },
  messages: [Message.RoleChanged, Message.SaveLoginRequired, Message.SaveFailed],
  execute: ({ role, harness, model, effort, context, max }) =>
    rolesApi.pipe(
      Effect.flatMap((api) =>
        api.setRole({ params: { role }, payload: { harness, model, effort, context, max } }),
      ),
      Effect.map((res) => {
        showRecord(res.record);
        return Message.RoleChanged({ role: { ...res.data, role } });
      }),
      Effect.catchTags(saveFailures),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const ResetRole = Command.define("ResetRole", {
  args: { role: RoleName },
  messages: [Message.RoleChanged, Message.SaveLoginRequired, Message.SaveFailed],
  execute: ({ role }) =>
    rolesApi.pipe(
      Effect.flatMap((api) => api.resetRole({ params: { role } })),
      Effect.map((res) => {
        showRecord(res.record);
        return Message.RoleChanged({ role: { ...res.data, role } });
      }),
      Effect.catchTags(saveFailures),
      Effect.provide(FetchHttpClient.layer),
    ),
});

const bindingArgs = {
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  context: Schema.Number,
  max: Schema.Number,
};

export const AddBinding = Command.define("AddBinding", {
  args: bindingArgs,
  messages: [Message.RoleChanged, Message.SaveLoginRequired, Message.SaveFailed],
  execute: (payload) =>
    rolesApi.pipe(
      Effect.flatMap((api) => api.addImplementerBinding({ payload })),
      Effect.map((res) => {
        showRecord(res.record);
        return Message.RoleChanged({ role: { ...res.data, role: "implementer" } });
      }),
      Effect.catchTags(saveFailures),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const SetBinding = Command.define("SetBinding", {
  args: { id: Schema.Number, ...bindingArgs },
  messages: [Message.RoleChanged, Message.SaveLoginRequired, Message.SaveFailed],
  execute: ({ id, ...payload }) =>
    rolesApi.pipe(
      Effect.flatMap((api) => api.setImplementerBinding({ params: { id }, payload })),
      Effect.map((res) => {
        showRecord(res.record);
        return Message.RoleChanged({ role: { ...res.data, role: "implementer" } });
      }),
      Effect.catchTags(saveFailures),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const RemoveBinding = Command.define("RemoveBinding", {
  args: { id: Schema.Number },
  messages: [Message.BindingsChanged, Message.SaveLoginRequired, Message.SaveFailed],
  execute: ({ id }) =>
    rolesApi.pipe(
      Effect.flatMap((api) => api.removeImplementerBinding({ params: { id } })),
      Effect.map((res) => {
        showRecord(res.record);
        return Message.BindingsChanged({
          role: { ...res.data, role: "implementer" },
          tab: "0",
        });
      }),
      Effect.catchTags(saveFailures),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const RequestLogin = Command.define("RequestLogin", {
  messages: [Message.CompletedRequestLogin],
  execute: Effect.sync(() => {
    window.dispatchEvent(new CustomEvent("mobius:login"));
  }).pipe(Effect.as(Message.CompletedRequestLogin())),
});

// The view changes in the next animation frame, and the frame after it has the new tab.
export const ScrollTabIntoView = Command.define("ScrollTabIntoView", {
  args: { tab: Schema.String },
  messages: [Message.CompletedScrollTab],
  execute: ({ tab }) =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              document
                .getElementById(`role-bindings-tab-${tab}`)
                ?.scrollIntoView({ block: "nearest", inline: "nearest" });
              resolve();
            }),
          );
        }),
    ).pipe(Effect.as(Message.CompletedScrollTab())),
});
