import { Schema } from "effect";
import { HarnessChoices as HarnessChoicesSchema } from "server/api/harnesses";
import { Role as ServerRole } from "server/api/roles";
import { GetWorkstreamDetailsResponse } from "@/api/schemas.gen";

export const HarnessChoices = HarnessChoicesSchema;
export const NextSetting = GetWorkstreamDetailsResponse.fields.data.fields.lead;
export const Role = ServerRole;

export const IssueSetting = Schema.Struct({
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.String,
});

const Workstream = { owner: Schema.String, name: Schema.String, number: Schema.Number };

// The place that a setting belongs to: the Implementer of a task, or the Lead, the Implementer or the Operator of a
// Workstream.
export const Target = Schema.Union([
  Schema.TaggedStruct("Task", Workstream),
  Schema.TaggedStruct("Lead", Workstream),
  Schema.TaggedStruct("WorkstreamImplementer", Workstream),
  Schema.TaggedStruct("Operator", Workstream),
]);

export const Choice = Schema.Literals(["harness", "model", "effort"]);

export type HarnessChoices = typeof HarnessChoices.Type;
export type NextSetting = typeof NextSetting.Type;
export type Role = typeof Role.Type;
export type IssueSetting = typeof IssueSetting.Type;
export type Target = typeof Target.Type;
export type Choice = typeof Choice.Type;
