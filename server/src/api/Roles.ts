import { Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { BadRequestBody, QueryErrors } from "./Usage.ts";
import { Envelope, errorBody } from "./Wire.ts";

export class RoleRefused extends Schema.TaggedError<RoleRefused>()("RoleRefused", {
  error: Schema.String,
}) {}
export const RoleRefusedBody = errorBody("RoleRefused", RoleRefused, 422);

export class RoleNotFound extends Schema.TaggedError<RoleNotFound>()("RoleNotFound", {
  error: Schema.String,
}) {}
export const RoleNotFoundBody = errorBody("RoleNotFound", RoleNotFound, 404);

export const RoleName = Schema.Literals([
  "lead",
  "coordinator",
  "triager",
  "implementer",
  "researcher",
  "reviewer",
  "judge",
  "curator",
  "diagnoser",
  "operator",
]);

// The UI tells for each field if a row of role_settings gives it. Else config.toml gives it.
export const RoleFields = Schema.Struct({
  harness: Schema.Boolean,
  model: Schema.Boolean,
  effort: Schema.Boolean,
  context: Schema.Boolean,
  max: Schema.Boolean,
});

const bindingFields = {
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  context: Schema.Int,
  max: Schema.Int,
};

export const MoreBinding = Schema.Struct({ id: Schema.Int, ...bindingFields });

export const Role = Schema.Struct({
  role: Schema.String,
  ...bindingFields,
  ui: RoleFields,
  moreBindings: Schema.Array(MoreBinding),
});

const text = Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("")));
const count = Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0)));

// A field that the body leaves out is empty or 0. An empty effort means that the Harness uses its own default or the
// model has no effort levels.
export const BindingBody = Schema.Struct({
  harness: text,
  model: text,
  effort: text,
  context: count,
  max: count,
});

const ActionEnvelope = <S extends Schema.Top>(data: S) =>
  Schema.Struct({ data, record: Schema.String });

const errors = [BadRequestBody, RoleNotFoundBody, RoleRefusedBody, DatabaseError];

const BindingPath = { id: Schema.NumberFromString.pipe(Schema.decodeTo(Schema.Int)) };

export class RolesApiGroup extends HttpApiGroup.make("roles")
  .add(
    HttpApiEndpoint.get("listRoles", "/api/roles", {
      success: Envelope(Schema.Array(Role)),
      error: [BadRequestBody, DatabaseError],
    }),
    HttpApiEndpoint.put("setRole", "/api/roles/:role", {
      params: { role: RoleName },
      payload: BindingBody,
      success: ActionEnvelope(Role),
      error: errors,
    }),
    HttpApiEndpoint.delete("resetRole", "/api/roles/:role", {
      params: { role: RoleName },
      success: ActionEnvelope(Role),
      error: errors,
    }),
    HttpApiEndpoint.post("addImplementerBinding", "/api/roles/implementer/bindings", {
      payload: BindingBody,
      success: ActionEnvelope(Role),
      error: errors,
    }),
    HttpApiEndpoint.put("setImplementerBinding", "/api/roles/implementer/bindings/:id", {
      params: BindingPath,
      payload: BindingBody,
      success: ActionEnvelope(Role),
      error: errors,
    }),
    HttpApiEndpoint.delete("removeImplementerBinding", "/api/roles/implementer/bindings/:id", {
      params: BindingPath,
      success: ActionEnvelope(Role),
      error: errors,
    }),
  )
  .middleware(QueryErrors) {}

// set tells that a row of role_settings has a field of the Role.
export const MergedRole = Schema.Struct({
  role: Schema.String,
  ...bindingFields,
  set: Schema.Boolean,
});

// The Go roles call these routes. The proxy of the host sends no public request to them. implementerBindings gives the
// first binding of the Implementer with the id 0, and then the rows of implementer_bindings in the order of their id.
export class RoleReadsApiGroup extends HttpApiGroup.make("roleReads").add(
  HttpApiEndpoint.post("mergedRoles", "/internal/roles/merged", {
    success: Schema.Struct({ roles: Schema.Array(MergedRole) }),
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("implementerBindings", "/internal/roles/implementer-bindings", {
    success: Schema.Struct({ bindings: Schema.Array(MoreBinding) }),
    error: DatabaseError,
  }),
) {}
