import { Schema } from "effect";
import { HarnessChoices as HarnessChoicesSchema } from "server/api/harnesses";
import { RoleName as RoleNameSchema } from "server/api/roles";
import { Devices as DevicesSchema } from "server/api/devices";
import { VoiceLanguage as VoiceLanguageSchema } from "server/api/voice";
import {
  ListGitHubAppsResponse,
  ListMemoryFilesResponse,
  ListMemoryVersionsResponse,
} from "@/api/schemas.gen";

export const GitHubApp = ListGitHubAppsResponse.fields.data.value;
export const Devices = DevicesSchema;
export const VoiceLanguage = VoiceLanguageSchema;
export const MemoryFile = ListMemoryFilesResponse.fields.data.value;
export const MemoryVersion = ListMemoryVersionsResponse.fields.data.fields.versions.value;
export const HarnessChoices = HarnessChoicesSchema;
export const RoleName = RoleNameSchema;

export const SwitchKind = Schema.Literals(["start", "merge", "repairs"]);
export const SwitchStates = Schema.Struct({
  start: Schema.Boolean,
  merge: Schema.Boolean,
  repairs: Schema.Boolean,
});
export const SwitchErrors = Schema.Struct({
  start: Schema.String,
  merge: Schema.String,
  repairs: Schema.String,
});
export const SwitchChange = Schema.Struct({ kind: SwitchKind, on: Schema.Boolean });

export type GitHubApp = typeof GitHubApp.Type;
export type Devices = typeof Devices.Type;
export type VoiceLanguage = typeof VoiceLanguage.Type;
export type MemoryFile = typeof MemoryFile.Type;
export type MemoryVersion = typeof MemoryVersion.Type;
export type HarnessChoices = typeof HarnessChoices.Type;
export type RoleName = typeof RoleName.Type;
export type SwitchKind = typeof SwitchKind.Type;
export type SwitchStates = typeof SwitchStates.Type;
export type SwitchErrors = typeof SwitchErrors.Type;
export type SwitchChange = typeof SwitchChange.Type;
