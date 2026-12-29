import { Config, Context, DateTime, Effect, Layer, Schema, Semaphore } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { RoleNotFound, RoleRefused } from "./api/Roles.ts";
import type { MergedRole, MoreBinding, Role } from "./api/Roles.ts";
import { Access } from "./Access.ts";
import { Binding, GoRoles, NamedBinding } from "./GoRoles.ts";
import { type ChatRecord, GoSocket, GoSocketError } from "./GoSocket.ts";
import { HarnessChoices } from "./HarnessChoices.ts";
import { KeptSessions } from "./KeptSessions.ts";
import { Pauses } from "./Pauses.ts";
import { Slots } from "./Slots.ts";

export type OwnerRecord = typeof ChatRecord.Type;
type RoleBinding = typeof Binding.Type;
type Named = typeof NamedBinding.Type;
type More = typeof MoreBinding.Type;

const emptyBinding: RoleBinding = { harness: "", model: "", effort: "", context: 0, max: 0 };

// The Roles whose session leaves a wait for a pause when the Harness of its Role changes.
const movingRoles = [
  "lead",
  "coordinator",
  "implementer",
  "reviewer",
  "judge",
  "triager",
  "curator",
  "diagnoser",
  "researcher",
];

const title = (role: string) => `${role.slice(0, 1).toUpperCase()}${role.slice(1)}`;

const bindingText = (binding: RoleBinding) =>
  [
    binding.harness,
    ...(binding.model === "" ? [] : [binding.model]),
    ...(binding.effort === "" ? [] : [`effort ${binding.effort}`]),
    ...(binding.context === 0 ? [] : [`context ${binding.context}`]),
    `max ${binding.max}`,
  ].join(", ");

// The key of a binding in the kept sessions and the slot choices. The Go program writes the same form.
const bindingKey = (binding: RoleBinding) =>
  `{${binding.harness} ${binding.model} ${binding.effort} ${binding.context} ${binding.max}}`;

const bindingOf = ({ harness, model, effort, context, max }: RoleBinding): RoleBinding => ({
  harness,
  model,
  effort,
  context,
  max,
});

const refuse = (text: string) => new RoleRefused({ error: text });

const roleRecord = (text: string, linkText: string, role: string): OwnerRecord => ({
  text,
  chats: [],
  links: [{ text: linkText, kind: "role", repository: "", number: 0, name: role }],
  allOrganizations: true,
});

const requireClear = (refused: string) =>
  refused === "" ? Effect.void : Effect.fail(refuse(refused));

const roleHarnesses = (roles: ReadonlyArray<Named>, implementers: ReadonlyArray<More>) =>
  movingRoles.map((role) => ({
    role,
    harnesses:
      role === "implementer"
        ? implementers.map((binding) => binding.harness)
        : roles.filter((named) => named.role === role).map((named) => named.harness),
  }));

const replaced = (roles: ReadonlyArray<Named>, role: string, binding: RoleBinding) =>
  roles.map((named) => (named.role === role ? { role, ...bindingOf(binding) } : named));

const bindingRecord = (text: string) => roleRecord(text, "Implementer binding", "implementer");

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

const Setting = Schema.Struct({
  role: Schema.String,
  harness: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  effort: Schema.NullOr(Schema.String),
  context: Schema.NullOr(Schema.Int),
  max: Schema.NullOr(Schema.Int),
});

const StoredSetting = Schema.Struct({
  role: Schema.String,
  harness: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  effort: Schema.NullOr(Schema.String),
  context: Schema.NullOr(Schema.Int),
  max: Schema.NullOr(Schema.Int),
  updatedAt: Schema.String,
});

const BindingRow = Schema.Struct({ id: Schema.Int, ...Binding.fields });
const AddedRow = Schema.Struct({ id: Schema.Int });
const ChangedRow = Schema.Struct({ id: Schema.Int, ...Binding.fields, updatedAt: Schema.String });
const BindingId = Schema.Struct({ id: Schema.Int });
const RoleName = Schema.Struct({ role: Schema.String });
const NewBinding = Schema.Struct({ ...Binding.fields, updatedAt: Schema.String });

export class Roles extends Context.Service<
  Roles,
  {
    // list gives each Role in the order of config.toml, with its merged binding and the source of each value.
    readonly list: Effect.Effect<ReadonlyArray<typeof Role.Type>, DatabaseError>;
    // merged gives the Roles of config.toml with the role_settings rows over them. set tells that a row has a field.
    readonly merged: Effect.Effect<ReadonlyArray<typeof MergedRole.Type>, DatabaseError>;
    // implementerBindings gives the Implementer bindings after the first binding, in the order of their id.
    readonly implementerBindings: Effect.Effect<ReadonlyArray<More>, DatabaseError>;
    // withWriteLock runs effect while no other write of the Roles runs.
    readonly withWriteLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    // set sets the binding of the Role in the UI. The next session of the Role uses it, and a session that runs keeps
    // its binding. A field that is equal to the field of config.toml is not stored.
    readonly set: (
      role: string,
      binding: RoleBinding,
    ) => Effect.Effect<
      { readonly role: typeof Role.Type; readonly record: OwnerRecord },
      RoleNotFound | RoleRefused | DatabaseError | GoSocketError
    >;
    // reset removes the UI values of the Role, so it uses config.toml again.
    readonly reset: (
      role: string,
    ) => Effect.Effect<
      { readonly role: typeof Role.Type; readonly record: OwnerRecord },
      RoleNotFound | RoleRefused | DatabaseError | GoSocketError
    >;
    // addBinding adds binding at the end of the list of the Implementer bindings.
    readonly addBinding: (
      binding: RoleBinding,
    ) => Effect.Effect<
      { readonly role: typeof Role.Type; readonly record: OwnerRecord },
      RoleNotFound | RoleRefused | DatabaseError | GoSocketError
    >;
    // changeBinding changes the binding with the id, which is not the first binding.
    readonly changeBinding: (
      id: number,
      binding: RoleBinding,
    ) => Effect.Effect<
      { readonly role: typeof Role.Type; readonly record: OwnerRecord },
      RoleNotFound | RoleRefused | DatabaseError | GoSocketError
    >;
    // removeBinding removes the binding with the id. The id 0 is the first binding: the second binding takes its place.
    readonly removeBinding: (
      id: number,
    ) => Effect.Effect<
      { readonly role: typeof Role.Type; readonly record: OwnerRecord },
      RoleNotFound | RoleRefused | DatabaseError | GoSocketError
    >;
  }
>()("mobius/server/Roles") {
  static readonly layer = Layer.effect(
    Roles,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const go = yield* GoRoles;
      const access = yield* Access;
      const goSocket = yield* GoSocket;
      const pauses = yield* Pauses;
      const kept = yield* KeptSessions;
      const slots = yield* Slots;
      const choices = yield* HarnessChoices;
      const base = yield* Config.schema(
        Schema.fromJsonString(Schema.Array(NamedBinding)),
        "MOBIUS_ROLES",
      );
      const writes = yield* Semaphore.make(1);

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

      const upsertSetting = SqlSchema.void({
        Request: StoredSetting,
        execute: (row) => sql`
          INSERT INTO role_settings (role, harness, model, effort, max, context, updated_at)
          VALUES (${row.role}, ${row.harness}, ${row.model}, ${row.effort}, ${row.max}, ${row.context}, ${row.updatedAt})
          ON CONFLICT (role) DO UPDATE SET harness = excluded.harness, model = excluded.model,
            effort = excluded.effort, max = excluded.max, context = excluded.context,
            updated_at = excluded.updated_at`,
      });

      const deleteSetting = SqlSchema.void({
        Request: RoleName,
        execute: ({ role }) => sql`DELETE FROM role_settings WHERE role = ${role}`,
      });

      const insertBinding = SqlSchema.findOne({
        Request: NewBinding,
        Result: AddedRow,
        execute: (row) => sql`
          INSERT INTO implementer_bindings (harness, model, effort, context, max, updated_at)
          VALUES (${row.harness}, ${row.model}, ${row.effort}, ${row.context}, ${row.max}, ${row.updatedAt})
          RETURNING id`,
      });

      const updateBinding = SqlSchema.void({
        Request: ChangedRow,
        execute: (row) => sql`
          UPDATE implementer_bindings SET harness = ${row.harness}, model = ${row.model}, effort = ${row.effort},
            context = ${row.context}, max = ${row.max}, updated_at = ${row.updatedAt}
          WHERE id = ${row.id}`,
      });

      const deleteBinding = SqlSchema.void({
        Request: BindingId,
        execute: ({ id }) => sql`DELETE FROM implementer_bindings WHERE id = ${id}`,
      });

      const baseOf = (role: string) => base.find((named) => named.role === role);

      const withSetting = (named: Named, setting: typeof Setting.Type | undefined): Named => ({
        role: named.role,
        harness: setting?.harness ?? named.harness,
        model: setting?.model ?? named.model,
        effort: setting?.effort ?? named.effort,
        context: setting?.context ?? named.context,
        max: setting?.max ?? named.max,
      });

      const readSettings = database(findSettings());

      const readMore = database(findBindings());

      const mergedRoles = Effect.gen(function* () {
        const settings = yield* readSettings;
        return base.map((named) =>
          withSetting(
            named,
            settings.find((s) => s.role === named.role),
          ),
        );
      });

      const roleOf = (
        named: Named,
        settings: ReadonlyArray<typeof Setting.Type>,
        more: ReadonlyArray<More>,
      ) => {
        const setting = settings.find((s) => s.role === named.role);
        return {
          role: named.role,
          ...bindingOf(named),
          ui: {
            harness: setting?.harness != null,
            model: setting?.model != null,
            effort: setting?.effort != null,
            context: setting?.context != null,
            max: setting?.max != null,
          },
          moreBindings: named.role === "implementer" ? more : [],
        };
      };

      const roleNamed = Effect.fn("Roles.roleNamed")(function* (role: string) {
        const settings = yield* readSettings;
        const more = yield* readMore;
        const named = base.find((candidate) => candidate.role === role);
        if (named === undefined) {
          return yield* new RoleNotFound({ error: `The Role ${role} does not exist.` });
        }
        return roleOf(
          withSetting(
            named,
            settings.find((s) => s.role === role),
          ),
          settings,
          more,
        );
      });

      const list = Effect.gen(function* () {
        const settings = yield* readSettings;
        const more = yield* readMore;
        return base.map((named) =>
          roleOf(
            withSetting(
              named,
              settings.find((s) => s.role === named.role),
            ),
            settings,
            more,
          ),
        );
      });

      const merged = Effect.gen(function* () {
        const settings = yield* readSettings;
        return base.map((named) => {
          const setting = settings.find((s) => s.role === named.role);
          return {
            ...withSetting(named, setting),
            set:
              setting !== undefined &&
              (setting.harness !== null ||
                setting.model !== null ||
                setting.effort !== null ||
                setting.context !== null ||
                setting.max !== null),
          };
        });
      });

      const requireEffort = Effect.fn("Roles.requireEffort")(function* (
        role: string,
        binding: RoleBinding,
      ) {
        if (yield* choices.refusesEffort(binding)) {
          return yield* refuse(
            `roles.${role}.effort: ${binding.harness} gives no effort ${binding.effort} for the model ${binding.model}`,
          );
        }
      });

      const requireAccess = Effect.fn("Roles.requireAccess")(function* (
        current: RoleBinding,
        next: RoleBinding,
      ) {
        yield* requireClear(yield* access.check(bindingOf(current), bindingOf(next)));
      });

      // apply wakes the sessions that wait for a pause or a slot, after a change of the Roles. It moves each waiting
      // session whose Harness is not the new Harness of its Role (for the Implementer, of one of its bindings), and
      // closes each kept Implementer session that follows the Role and has no binding of the list.
      const apply = Effect.fn("Roles.apply")(function* (
        roles: ReadonlyArray<Named>,
        more: ReadonlyArray<More>,
      ) {
        const implementer = roles.find((named) => named.role === "implementer") ?? emptyBinding;
        const implementers = [{ id: 0, ...bindingOf(implementer) }, ...more];
        yield* pauses.move(roleHarnesses(roles, implementers));
        yield* kept
          .closeStale(implementers.map(bindingKey))
          .pipe(
            Effect.catchTag("DatabaseError", (error) =>
              Effect.logWarning("Mobius cannot close the stale kept sessions.").pipe(
                Effect.annotateLogs({ error: String(error.cause) }),
              ),
            ),
          );
        yield* goSocket.publishPauses;
        yield* go.applied.pipe(
          Effect.catchTag("GoSocketError", (error) =>
            Effect.logWarning("Mobius cannot wake the check slot waiters of the Go program.").pipe(
              Effect.annotateLogs({ error: error.message }),
            ),
          ),
        );
        yield* slots.wake;
      });

      const originalOf = Effect.fn("Roles.originalOf")(function* (role: string) {
        const original = baseOf(role);
        if (original === undefined) {
          return yield* new RoleNotFound({ error: `The Role ${role} does not exist.` });
        }
        return original;
      });

      const writeRole = Effect.fn("Roles.writeRole")(function* (
        original: Named,
        binding: RoleBinding,
      ) {
        const row = {
          role: original.role,
          harness: binding.harness === original.harness ? null : binding.harness,
          model: binding.model === original.model ? null : binding.model,
          effort: binding.effort === original.effort ? null : binding.effort,
          context: binding.context === original.context ? null : binding.context,
          max: binding.max === original.max ? null : binding.max,
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        };
        if (
          row.harness !== null ||
          row.model !== null ||
          row.effort !== null ||
          row.context !== null ||
          row.max !== null
        ) {
          yield* upsertSetting(row);
        } else {
          yield* deleteSetting({ role: original.role });
        }
      });

      const storeRole = Effect.fn("Roles.storeRole")(function* (
        role: string,
        binding: RoleBinding,
      ) {
        yield* database(writeRole(yield* originalOf(role), binding));
      });

      const checkRoles = Effect.fn("Roles.checkRoles")(function* (
        roles: ReadonlyArray<Named>,
        role: string,
      ) {
        yield* requireClear(yield* go.check(roles, [role]));
      });

      const answer = Effect.fn("Roles.answer")(function* (role: string, record: OwnerRecord) {
        return { role: yield* roleNamed(role), record };
      });

      const set = Effect.fn("Roles.set")(function* (role: string, binding: RoleBinding) {
        return yield* writes.withPermits(1)(
          Effect.gen(function* () {
            const roles = yield* mergedRoles;
            const target = roles.find((named) => named.role === role);
            if (target === undefined) {
              return yield* refuse(`The Role ${role} does not exist.`);
            }
            if (binding.max < 1) {
              return yield* refuse(`roles.${role}.max: must be 1 or more`);
            }
            const next = replaced(roles, role, binding);
            yield* checkRoles(next, role);
            yield* requireEffort(role, binding);
            yield* requireAccess(target, binding);
            yield* storeRole(role, binding);
            yield* apply(next, yield* readMore);
            return yield* answer(
              role,
              roleRecord(
                `You set the Role ${title(role)} to ${bindingText(binding)}.`,
                title(role),
                role,
              ),
            );
          }),
        );
      });

      const reset = Effect.fn("Roles.reset")(function* (role: string) {
        return yield* writes.withPermits(1)(
          Effect.gen(function* () {
            const roles = yield* mergedRoles;
            const target = roles.find((named) => named.role === role);
            const original = baseOf(role);
            if (target === undefined || original === undefined) {
              return yield* refuse(`The Role ${role} does not exist.`);
            }
            const binding = bindingOf(original);
            const next = replaced(roles, role, binding);
            yield* checkRoles(next, role);
            yield* requireEffort(role, binding);
            yield* requireAccess(target, binding);
            yield* database(deleteSetting({ role }));
            yield* apply(next, yield* readMore);
            return yield* answer(
              role,
              roleRecord(
                `You reset the Role ${title(role)} to ${bindingText(binding)}.`,
                title(role),
                role,
              ),
            );
          }),
        );
      });

      // checkImplementerChange gives the refusals of set for binding as a binding of the Implementer that replaces
      // current: a max below 1, a binding that config.toml would refuse, an effort that the Harness does not give, and
      // a failed access check when the Harness, the model or the effort changes.
      const checkImplementerChange = Effect.fn("Roles.checkImplementerChange")(function* (
        current: RoleBinding,
        binding: RoleBinding,
      ) {
        if (binding.max < 1) {
          return yield* refuse("roles.implementer.max: must be 1 or more");
        }
        yield* checkRoles(replaced(base, "implementer", binding), "implementer");
        yield* requireEffort("implementer", binding);
        yield* requireAccess(current, binding);
      });

      const addBinding = Effect.fn("Roles.addBinding")(function* (binding: RoleBinding) {
        return yield* writes.withPermits(1)(
          Effect.gen(function* () {
            yield* checkImplementerChange(emptyBinding, binding);
            yield* database(
              insertBinding({
                ...bindingOf(binding),
                updatedAt: DateTime.formatIso(yield* DateTime.now),
              }),
            );
            yield* apply(yield* mergedRoles, yield* readMore);
            return yield* answer(
              "implementer",
              bindingRecord(`You added the Implementer binding ${bindingText(binding)}.`),
            );
          }),
        );
      });

      const noBinding = new RoleNotFound({ error: "The Implementer has no such binding." });

      const changeBinding = Effect.fn("Roles.changeBinding")(function* (
        id: number,
        binding: RoleBinding,
      ) {
        return yield* writes.withPermits(1)(
          Effect.gen(function* () {
            const more = yield* readMore;
            const old = more.find((candidate) => candidate.id === id);
            if (old === undefined) {
              return yield* noBinding;
            }
            yield* checkImplementerChange(old, binding);
            yield* database(
              updateBinding({
                id,
                ...bindingOf(binding),
                updatedAt: DateTime.formatIso(yield* DateTime.now),
              }),
            );
            yield* apply(yield* mergedRoles, yield* readMore);
            return yield* answer(
              "implementer",
              bindingRecord(
                `You changed the Implementer binding ${bindingText(old)} to ${bindingText(binding)}.`,
              ),
            );
          }),
        );
      });

      const removeFirstBinding = Effect.fn("Roles.removeFirstBinding")(function* (
        more: ReadonlyArray<More>,
      ) {
        const second = more[0];
        if (second === undefined) {
          return yield* refuse(
            "The Implementer has only one binding. Add another binding before you remove it.",
          );
        }
        const roles = yield* mergedRoles;
        const first = roles.find((named) => named.role === "implementer") ?? emptyBinding;
        yield* checkImplementerChange(first, second);
        const original = yield* originalOf("implementer");
        yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* writeRole(original, second);
              yield* deleteBinding({ id: second.id });
            }),
          ),
        );
        // The running sessions of the second binding keep their count under the id 0. The sessions of the removed
        // first binding keep their own counter, which no id reaches.
        yield* slots.removeBinding({ id: 0, replaceWith: second.id });
        yield* apply(replaced(roles, "implementer", second), more.slice(1));
        return yield* answer(
          "implementer",
          bindingRecord(`You removed the Implementer binding ${bindingText(first)}.`),
        );
      });

      const removeBinding = Effect.fn("Roles.removeBinding")(function* (id: number) {
        return yield* writes.withPermits(1)(
          Effect.gen(function* () {
            const more = yield* readMore;
            if (id === 0) {
              return yield* removeFirstBinding(more);
            }
            const removed = more.find((candidate) => candidate.id === id);
            if (removed === undefined) {
              return yield* noBinding;
            }
            yield* database(deleteBinding({ id }));
            yield* slots.removeBinding({ id });
            yield* apply(
              yield* mergedRoles,
              more.filter((candidate) => candidate.id !== id),
            );
            return yield* answer(
              "implementer",
              bindingRecord(`You removed the Implementer binding ${bindingText(removed)}.`),
            );
          }),
        );
      });

      return Roles.of({
        list,
        merged,
        implementerBindings: readMore,
        withWriteLock: writes.withPermits(1),
        set,
        reset,
        addBinding,
        changeBinding,
        removeBinding,
      });
    }),
  );
}
