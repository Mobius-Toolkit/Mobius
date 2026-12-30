import { Context, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { IssueSettingRefused } from "./api/IssueSettings.ts";
import { Roles } from "./Roles.ts";

// The session that the binding is for. role is the Role of the sessions table. issue is 0 for a session with no task
// issue.
export type SessionSpec = {
  readonly role: string;
  readonly repository: string;
  readonly workstreamRepository: string;
  readonly workstream: number;
  readonly issue: number;
};

export type Setting = {
  readonly harness: string;
  readonly model: string;
  readonly effort: string;
};

export const BoundBinding = Schema.Struct({
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  context: Schema.Int,
  max: Schema.Int,
  level: Schema.String,
});

const StoredBinding = Schema.Struct({
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.String,
});
const BindingRequest = Schema.Struct({
  repository: Schema.String,
  issue: Schema.Int,
  role: Schema.String,
});

// The Role of the Lead sessions in the sessions table is lead_chat.
export const sessionRoleOf = (role: string) => (role === "lead" ? "lead_chat" : role);

const roleNameOf = (role: string) => (role === "lead_chat" ? "lead" : role);

const settingRoleOf = (role: string) =>
  role === "implementer" || role === "operator" ? role : role === "lead_chat" ? "lead" : "";

// Only the Harness that has a context limit keeps the context of the Role.
const hasContextLimit = (harness: string) => harness === "claude-code";

const withSetting = <A extends { readonly context: number }>(binding: A, setting: Setting) => ({
  ...binding,
  ...setting,
  context: hasContextLimit(setting.harness) ? binding.context : 0,
});

export class SessionBinding extends Context.Service<
  SessionBinding,
  {
    // binding gives the binding of the session of spec, and its level. The first setting of the task, the Workstream
    // or the Role wins. A setting gives the Harness, the model and the effort over the Role binding.
    readonly binding: (
      spec: SessionSpec,
    ) => Effect.Effect<typeof BoundBinding.Type, IssueSettingRefused | DatabaseError>;
    // next gives the Role binding of the session of spec with the setting over it.
    readonly next: (
      spec: SessionSpec,
      setting: Setting,
    ) => Effect.Effect<
      Omit<typeof BoundBinding.Type, "level">,
      IssueSettingRefused | DatabaseError
    >;
  }
>()("mobius/server/SessionBinding") {
  static readonly layer = Layer.effect(
    SessionBinding,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const roles = yield* Roles;

      const findBinding = SqlSchema.findOneOption({
        Request: BindingRequest,
        Result: StoredBinding,
        execute: ({ repository, issue, role }) => sql`
          SELECT harness, model, effort FROM issue_bindings
          WHERE repository = ${repository} AND issue = ${issue} AND role = ${role}`,
      });

      const roleBindingOf = Effect.fn("SessionBinding.roleBindingOf")(function* (
        spec: SessionSpec,
      ) {
        const merged = yield* roles.merged;
        const named = merged.find((role) => role.role === roleNameOf(spec.role));
        if (named === undefined) {
          return yield* new IssueSettingRefused({
            error: `The Role ${spec.role} has no Role binding`,
          });
        }
        return {
          harness: named.harness,
          model: named.model,
          effort: named.effort,
          context: named.context,
          max: named.max,
        };
      });

      const next = Effect.fn("SessionBinding.next")(function* (
        spec: SessionSpec,
        setting: Setting,
      ) {
        return withSetting(yield* roleBindingOf(spec), setting);
      });

      const binding = Effect.fn("SessionBinding.binding")(function* (spec: SessionSpec) {
        const role = { ...(yield* roleBindingOf(spec)), level: "role" };
        const settingRole = settingRoleOf(spec.role);
        if (settingRole === "") {
          return role;
        }
        const places = [
          ...(spec.role === "implementer" && spec.issue !== 0
            ? [{ repository: spec.repository, issue: spec.issue, level: "task" }]
            : []),
          {
            repository: spec.workstreamRepository,
            issue: spec.workstream,
            level: "workstream",
          },
        ];
        for (const place of places) {
          const found = yield* findBinding({
            repository: place.repository,
            issue: place.issue,
            role: settingRole,
          }).pipe(Effect.mapError((cause) => new DatabaseError({ cause })));
          if (Option.isSome(found)) {
            return { ...withSetting(role, found.value), level: place.level };
          }
        }
        return role;
      });

      return SessionBinding.of({ binding, next });
    }),
  );
}
