import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { GoSocket } from "../GoSocket.ts";
import type { GoSocketError } from "../GoSocket.ts";
import { Roles } from "../Roles.ts";
import type { OwnerRecord } from "../Roles.ts";
import { Api } from "./Api.ts";
import type { Role } from "./Roles.ts";

export const RolesHandlers = HttpApiBuilder.group(
  Api,
  "roles",
  Effect.fn(function* (handlers) {
    const roles = yield* Roles;
    const goSocket = yield* GoSocket;

    const answer = ({ role, record }: { role: typeof Role.Type; record: OwnerRecord }) =>
      goSocket.record(record).pipe(Effect.as({ data: role, record: record.text }));

    const changed = <A extends { role: typeof Role.Type; record: OwnerRecord }, E, R>(
      effect: Effect.Effect<A, E | GoSocketError, R>,
    ) => effect.pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.flatMap(answer));

    return handlers
      .handle("listRoles", () => roles.list.pipe(Effect.map((data) => ({ data }))))
      .handle("setRole", ({ params, payload }) => changed(roles.set(params.role, payload)))
      .handle("resetRole", ({ params }) => changed(roles.reset(params.role)))
      .handle("addImplementerBinding", ({ payload }) => changed(roles.addBinding(payload)))
      .handle("setImplementerBinding", ({ params, payload }) =>
        changed(roles.changeBinding(params.id, payload)),
      )
      .handle("removeImplementerBinding", ({ params }) => changed(roles.removeBinding(params.id)));
  }),
);

export const RoleReadsHandlers = HttpApiBuilder.group(
  Api,
  "roleReads",
  Effect.fn(function* (handlers) {
    const roles = yield* Roles;

    return handlers
      .handle("mergedRoles", () => roles.merged.pipe(Effect.map((merged) => ({ roles: merged }))))
      .handle("implementerBindings", () =>
        roles.implementerBindings.pipe(Effect.map((bindings) => ({ bindings }))),
      );
  }),
);
