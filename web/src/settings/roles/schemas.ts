import { Schema } from "effect";
import { Role as ServerRole } from "server/api/roles";
import { RoleName } from "../schemas";

// The server gives the name of a role as a text, and the request of a role takes only the names of RoleName.
const ListedRole = ServerRole;

export const Role = Schema.Struct({ ...ListedRole.fields, role: RoleName });

export const Choice = Schema.Literals(["harness", "model", "effort"]);

export type ListedRole = typeof ListedRole.Type;
export type Role = typeof Role.Type;
export type Choice = typeof Choice.Type;
