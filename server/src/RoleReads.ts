import { Config, Context, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import type { MoreBinding } from "./api/Roles.ts";
import { Binding, NamedBinding } from "./GoRoles.ts";

type Named = typeof NamedBinding.Type;
type More = typeof MoreBinding.Type;

export const emptyBinding: typeof Binding.Type = {
  harness: "",
  model: "",
  effort: "",
  context: 0,
  max: 0,
};

export const bindingOf = ({
  harness,
  model,
  effort,
  context,
  max,
}: typeof Binding.Type): typeof Binding.Type => ({
  harness,
  model,
  effort,
  context,
  max,
});

// implementerList gives the first binding of the Implementer with the id 0, and then more.
export const implementerList = (
  roles: ReadonlyArray<Named>,
  more: ReadonlyArray<More>,
): ReadonlyArray<More> => {
  const first = roles.find((named) => named.role === "implementer") ?? emptyBinding;
  return [{ id: 0, ...bindingOf(first) }, ...more];
};

export const Setting = Schema.Struct({
  role: Schema.String,
  harness: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  effort: Schema.NullOr(Schema.String),
  context: Schema.NullOr(Schema.Int),
  max: Schema.NullOr(Schema.Int),
});

const BindingRow = Schema.Struct({ id: Schema.Int, ...Binding.fields });

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

export class RoleReads extends Context.Service<
  RoleReads,
  {
    // base gives the Roles of config.toml.
    readonly base: ReadonlyArray<Named>;
    // settings gives the role_settings rows.
    readonly settings: Effect.Effect<ReadonlyArray<typeof Setting.Type>, DatabaseError>;
    // withSetting gives named with the fields of setting over it.
    readonly withSetting: (named: Named, setting: typeof Setting.Type | undefined) => Named;
    // merged gives the Roles of config.toml with the role_settings rows over them.
    readonly merged: Effect.Effect<ReadonlyArray<Named>, DatabaseError>;
    // moreBindings gives the Implementer bindings after the first binding, in the order of their id.
    readonly moreBindings: Effect.Effect<ReadonlyArray<More>, DatabaseError>;
    // implementerBindings gives the bindings of the Implementer in the order of the list: the first binding with
    // the id 0, and then the other bindings.
    readonly implementerBindings: Effect.Effect<ReadonlyArray<More>, DatabaseError>;
  }
>()("mobius/server/RoleReads") {
  static readonly layer = Layer.effect(
    RoleReads,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const base = yield* Config.schema(
        Schema.fromJsonString(Schema.Array(NamedBinding)),
        "MOBIUS_ROLES",
      );

      const findSettings = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Setting,
        execute: () => sql`SELECT role, harness, model, effort, context, max FROM role_settings`,
      });

      const findBindings = SqlSchema.findAll({
        Request: Schema.Void,
        Result: BindingRow,
        execute: () =>
          sql`SELECT id, harness, model, effort, context, max FROM implementer_bindings ORDER BY id`,
      });

      const withSetting = (named: Named, setting: typeof Setting.Type | undefined): Named => ({
        role: named.role,
        harness: setting?.harness ?? named.harness,
        model: setting?.model ?? named.model,
        effort: setting?.effort ?? named.effort,
        context: setting?.context ?? named.context,
        max: setting?.max ?? named.max,
      });

      const settings = database(findSettings());
      const moreBindings = database(findBindings());

      const merged = Effect.gen(function* () {
        const rows = yield* settings;
        return base.map((named) =>
          withSetting(
            named,
            rows.find((s) => s.role === named.role),
          ),
        );
      });

      const implementerBindings = Effect.gen(function* () {
        const roles = yield* merged;
        const more = yield* moreBindings;
        return implementerList(roles, more);
      });

      return RoleReads.of({
        base,
        settings,
        withSetting,
        merged,
        moreBindings,
        implementerBindings,
      });
    }),
  );
}
