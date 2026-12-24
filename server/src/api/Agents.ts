import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { BadRequestBody, QueryErrors } from "./Usage.ts";
import { Envelope, errorBody } from "./Wire.ts";

export const TranscriptLine = Schema.Struct({
  id: Schema.Int,
  session: Schema.Int,
  time: Schema.String,
  kind: Schema.Literals(["prompt", "update", "mcp_call", "error", "check"]),
  text: Schema.String,
  harnessToolName: Schema.String,
  body: Schema.String,
  folded: Schema.Boolean,
  error: Schema.Boolean,
  raw: Schema.String,
});

export const TranscriptPage = Schema.Struct({
  lines: Schema.Array(TranscriptLine),
  older: Schema.Boolean,
});

// wait is the kind of the wait of the session, or an empty text while it does not wait.
export const AgentWait = Schema.Literals([
  "",
  "paused",
  "start_off",
  "drain",
  "no_access",
  "slot",
  "check_slot",
  "low_load",
  "local_check",
  "init",
  "harness_start",
  "ci",
  "lead",
  "owner",
  "start_implementer",
  "owner_action",
]);

const Timestamp = Schema.String;

export const Agent = Schema.Struct({
  id: Schema.Int,
  role: Schema.String,
  name: Schema.String,
  title: Schema.String,
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  organization: Schema.String,
  repository: Schema.String,
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
  issue: Schema.NullOr(Schema.Int),
  issueTitle: Schema.NullOr(Schema.String),
  parent: Schema.NullOr(Schema.Int),
  startedAt: Timestamp,
  endedAt: Schema.NullOr(Timestamp),
  endReason: Schema.String,
  queueReason: Schema.String,
  pausedUntil: Schema.NullOr(Timestamp),
  wait: AgentWait,
  working: Schema.Boolean,
  keptUntil: Schema.NullOr(Timestamp),
});

export const ActiveAgent = Schema.Struct({
  agent: Agent,
  workstreamTitle: Schema.NullOr(Schema.String),
  issueTitle: Schema.NullOr(Schema.String),
  pullRequest: Schema.NullOr(Schema.Int),
});

// count is the number of sessions of the Role that hold a slot. A queued session holds no slot.
export const AgentGroup = Schema.Struct({
  name: Schema.String,
  count: Schema.Int,
  max: Schema.Int,
  agents: Schema.Array(ActiveAgent),
});

// The groups are in the order Lead, Coordinator, Triager, Implementer, Researcher, Reviewer, Judge, Curator, Diagnoser,
// Operator.
export const ActiveAgents = Schema.Struct({ groups: Schema.Array(AgentGroup) });

export class AgentsFailed extends Schema.TaggedError<AgentsFailed>()("AgentsFailed", {
  error: Schema.String,
}) {}
export const AgentsFailedBody = errorBody("AgentsFailed", AgentsFailed, 502);

export const Id = Schema.NumberFromString.pipe(Schema.decodeTo(Schema.Int));

export class AgentsApiGroup extends HttpApiGroup.make("agents")
  .add(
    HttpApiEndpoint.get("listActiveAgents", "/api/agents", {
      success: Envelope(ActiveAgents),
      error: [AgentsFailedBody, DatabaseError],
    }),
    HttpApiEndpoint.get("transcript", "/api/agents/:id/transcript", {
      params: { id: Id },
      query: { before: Schema.optional(Id) },
      success: Envelope(TranscriptPage),
      error: [BadRequestBody, DatabaseError],
    }),
  )
  .middleware(QueryErrors) {}
