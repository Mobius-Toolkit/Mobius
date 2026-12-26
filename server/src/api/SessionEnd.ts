import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { UsageSubject } from "./TurnUsage.ts";

// keep tells that a later round continues the session, so its usage state stays. scratch is the directory that the end
// removes, or "". slotTicket is the id of the slot of the session, or 0. tracked and uncounted tell which count of the
// drain the end releases.
export const EndSession = Schema.Struct({
  reason: Schema.String,
  keep: Schema.Boolean,
  subject: UsageSubject,
  scratch: Schema.String,
  slotTicket: Schema.Int,
  tracked: Schema.Boolean,
  uncounted: Schema.Boolean,
  untrackId: Schema.String,
});

// error is the text of the Transcript row that the end adds before it ends the session with the reason "failed".
export const FailSession = Schema.Struct({ ...EndSession.fields, error: Schema.String });

export class SessionEndFailed extends Schema.TaggedError<SessionEndFailed>()(
  "SessionEndFailed",
  { error: Schema.String },
  { httpApiStatus: 500 },
) {}

const id = { id: Schema.Int };
const errors = [DatabaseError, SessionEndFailed];

export class SessionEndApiGroup extends HttpApiGroup.make("sessionEnd")
  .add(
    HttpApiEndpoint.post("endSession", "/internal/sessions/:id/end", {
      params: id,
      payload: EndSession,
      success: Schema.Struct({}),
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("failSession", "/internal/sessions/:id/fail", {
      params: id,
      payload: FailSession,
      success: Schema.Struct({}),
      error: errors,
    }),
  ) {}
