import { Schema } from "effect";
import { Pause as PauseSchema } from "server/api/pauses";
import { GetCheckupResponse, GetCheckupToolsResponse } from "@/api/schemas.gen";

export const Checkup = GetCheckupResponse.fields.data;
export const ToolCheck = GetCheckupToolsResponse.fields.data.value;
export const Pause = PauseSchema;

export const FixButton = Schema.Struct({ text: Schema.String, pending: Schema.Boolean });

export type Checkup = typeof Checkup.Type;
export type ToolCheck = typeof ToolCheck.Type;
export type Pause = typeof Pause.Type;
export type FixButton = typeof FixButton.Type;
