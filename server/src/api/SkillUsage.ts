import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { errorBody } from "./Wire.ts";

export class SkillUsageFailed extends Schema.TaggedError<SkillUsageFailed>()("SkillUsageFailed", {
  error: Schema.String,
}) {}
export const SkillUsageFailedBody = errorBody("SkillUsageFailed", SkillUsageFailed, 502);

// from and to are RFC 3339 times. The period has the uses and the copies from from, and before to. unrecorded are the
// Harnesses for which Mobius records no skill use.
export const SkillUsageRequest = Schema.Struct({
  organization: Schema.String,
  from: Schema.String,
  to: Schema.String,
  unrecorded: Schema.Array(Schema.String),
});

export const SkillUsageFolder = Schema.Struct({
  folder: Schema.String,
  problems: Schema.Array(Schema.String),
});

// A role count adds the sessions of one skill, Harness and role.
export const SkillRoleCount = Schema.Struct({
  skill: Schema.String,
  harness: Schema.String,
  role: Schema.String,
  source: Schema.Literals(["copied", "harness"]),
  had: Schema.Int,
  used: Schema.Int,
});

// text is the list of the skills with their usage. folders and roles give the same data for the weekly review.
export const SkillUsageAnswer = Schema.Struct({
  found: Schema.Boolean,
  text: Schema.String,
  folders: Schema.Array(SkillUsageFolder),
  roles: Schema.Array(SkillRoleCount),
});

const errors = [SkillUsageFailedBody, DatabaseError];

export class SkillUsageApiGroup extends HttpApiGroup.make("skillUsage").add(
  HttpApiEndpoint.post("readSkillUsage", "/internal/skills/usage", {
    payload: SkillUsageRequest,
    success: SkillUsageAnswer,
    error: errors,
  }),
  HttpApiEndpoint.post("moveOldSkillUses", "/internal/skills/move-old-uses", {
    success: Schema.Struct({}),
    error: errors,
  }),
) {}
