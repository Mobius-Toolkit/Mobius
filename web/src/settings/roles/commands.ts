import { Effect, Schema } from "effect";
import { Command } from "foldkit";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Api } from "server/api";
import { failureOf, unavailable, unreadable } from "@/lib/apiFailure";
import {
  addImplementerBinding,
  listRoles,
  removeImplementerBinding,
  resetRole,
  setImplementerBinding,
  setRole,
} from "@/api/api.gen";
import { request } from "@/lib/effects";
import { showRecord } from "@/lib/notice";
import { RoleName } from "../schemas";
import { Message } from "./message";

const isRoleName = Schema.is(RoleName);

export const FetchRoles = Command.define("FetchRoles", {
  messages: [Message.RolesLoaded, Message.LoginRequired, Message.RolesFailed],
  execute: request(() => listRoles()).pipe(
    Effect.map((res) => {
      if (res.status === 401) {
        return Message.LoginRequired();
      }
      if (res.status !== 200) {
        return Message.RolesFailed({ error: res.data.error });
      }
      return Message.RolesLoaded({
        roles: res.data.data.flatMap((role) =>
          isRoleName(role.role) ? [{ ...role, role: role.role }] : [],
        ),
      });
    }),
    Effect.catchTag("RequestFailed", (error) =>
      Effect.succeed(Message.RolesFailed({ error: error.message })),
    ),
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
    request(() => setRole(role, { harness, model, effort, context, max })).pipe(
      Effect.map((res) => {
        if (res.status === 401) {
          return Message.SaveLoginRequired();
        }
        if (res.status !== 200) {
          return Message.SaveFailed({ error: res.data.error });
        }
        showRecord(res.data.record);
        return Message.RoleChanged({ role: { ...res.data.data, role } });
      }),
      Effect.catchTag("RequestFailed", (error) =>
        Effect.succeed(Message.SaveFailed({ error: error.message })),
      ),
    ),
});

export const ResetRole = Command.define("ResetRole", {
  args: { role: RoleName },
  messages: [Message.RoleChanged, Message.SaveLoginRequired, Message.SaveFailed],
  execute: ({ role }) =>
    request(() => resetRole(role)).pipe(
      Effect.map((res) => {
        if (res.status === 401) {
          return Message.SaveLoginRequired();
        }
        if (res.status !== 200) {
          return Message.SaveFailed({ error: res.data.error });
        }
        showRecord(res.data.record);
        return Message.RoleChanged({ role: { ...res.data.data, role } });
      }),
      Effect.catchTag("RequestFailed", (error) =>
        Effect.succeed(Message.SaveFailed({ error: error.message })),
      ),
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
  execute: (body) =>
    request(() => addImplementerBinding(body)).pipe(
      Effect.map((res) => {
        if (res.status === 401) {
          return Message.SaveLoginRequired();
        }
        if (res.status !== 200) {
          return Message.SaveFailed({ error: res.data.error });
        }
        showRecord(res.data.record);
        return Message.RoleChanged({ role: { ...res.data.data, role: "implementer" } });
      }),
      Effect.catchTag("RequestFailed", (error) =>
        Effect.succeed(Message.SaveFailed({ error: error.message })),
      ),
    ),
});

export const SetBinding = Command.define("SetBinding", {
  args: { id: Schema.Number, ...bindingArgs },
  messages: [Message.RoleChanged, Message.SaveLoginRequired, Message.SaveFailed],
  execute: ({ id, ...body }) =>
    request(() => setImplementerBinding(id, body)).pipe(
      Effect.map((res) => {
        if (res.status === 401) {
          return Message.SaveLoginRequired();
        }
        if (res.status !== 200) {
          return Message.SaveFailed({ error: res.data.error });
        }
        showRecord(res.data.record);
        return Message.RoleChanged({ role: { ...res.data.data, role: "implementer" } });
      }),
      Effect.catchTag("RequestFailed", (error) =>
        Effect.succeed(Message.SaveFailed({ error: error.message })),
      ),
    ),
});

export const RemoveBinding = Command.define("RemoveBinding", {
  args: { id: Schema.Number },
  messages: [Message.BindingsChanged, Message.SaveLoginRequired, Message.SaveFailed],
  execute: ({ id }) =>
    request(() => removeImplementerBinding(id)).pipe(
      Effect.map((res) => {
        if (res.status === 401) {
          return Message.SaveLoginRequired();
        }
        if (res.status !== 200) {
          return Message.SaveFailed({ error: res.data.error });
        }
        showRecord(res.data.record);
        return Message.BindingsChanged({
          role: { ...res.data.data, role: "implementer" },
          tab: "0",
        });
      }),
      Effect.catchTag("RequestFailed", (error) =>
        Effect.succeed(Message.SaveFailed({ error: error.message })),
      ),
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
