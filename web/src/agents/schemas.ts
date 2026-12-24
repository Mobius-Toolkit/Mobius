import {
  ActiveAgent as ActiveAgentSchema,
  ActiveAgents as ActiveAgentsSchema,
} from "server/api/agents";

export const ActiveAgents = ActiveAgentsSchema;
export const ActiveAgent = ActiveAgentSchema;

export type ActiveAgents = typeof ActiveAgents.Type;
export type ActiveAgent = typeof ActiveAgent.Type;
