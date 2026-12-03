import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { BadRequestBody, QueryErrors } from "./Usage.ts";
import { Envelope } from "./Wire.ts";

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

export const Id = Schema.NumberFromString.pipe(Schema.decodeTo(Schema.Int));

export class AgentsApiGroup extends HttpApiGroup.make("agents")
  .add(
    HttpApiEndpoint.get("transcript", "/api/agents/:id/transcript", {
      params: { id: Id },
      query: { before: Schema.optional(Id) },
      success: Envelope(TranscriptPage),
      error: [BadRequestBody, DatabaseError],
    }),
  )
  .middleware(QueryErrors) {}
