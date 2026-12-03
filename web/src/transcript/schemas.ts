import { TranscriptLine } from "server/api/agents";
import { ListAgentsResponse } from "@/api/schemas.gen";

export const Line = TranscriptLine;
export const Agent = ListAgentsResponse.fields.data.value;

export type Line = typeof Line.Type;
export type Agent = typeof Agent.Type;
