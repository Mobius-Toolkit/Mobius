import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { BadRequestBody, QueryErrors } from "./Usage.ts";
import { Envelope, errorBody } from "./Wire.ts";

export const PauseUser = Schema.Struct({
  kind: Schema.Literals(["role", "workstream", "task", "session"]),
  role: Schema.String,
  binding: Schema.String,
  repository: Schema.String,
  number: Schema.Int,
  title: Schema.String,
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
  workstreamTitle: Schema.String,
});

export const Pause = Schema.Struct({
  harness: Schema.String,
  pausedUntil: Schema.String,
  reason: Schema.String,
  users: Schema.Array(PauseUser),
});

export class PauseFailed extends Schema.TaggedError<PauseFailed>()("PauseFailed", {
  error: Schema.String,
}) {}
export const PauseFailedBody = errorBody("PauseFailed", PauseFailed, 502);

const RecordBody = Schema.Struct({ record: Schema.String });

const errors = [BadRequestBody, PauseFailedBody, DatabaseError];

export class PausesApiGroup extends HttpApiGroup.make("pauses")
  .add(
    HttpApiEndpoint.get("listPauses", "/api/pauses", {
      success: Envelope(Schema.Array(Pause)),
      error: errors,
    }),
    HttpApiEndpoint.post("resumePause", "/api/pauses/:harness/resume", {
      params: { harness: Schema.String },
      success: RecordBody,
      error: errors,
    }),
  )
  .middleware(QueryErrors) {}

// data is the raw JSON text of the data of the ACP error, or null.
export const PauseError = Schema.Struct({
  code: Schema.Int,
  message: Schema.String,
  data: Schema.NullOr(Schema.String),
});

// An error is a failed prompt: the pause starts when it is a usage limit of the Harness. hint is the last reset time of the
// usage updates of the session, in nanoseconds since the Unix epoch as decimal text, or null. A reply is the text of a
// reply: a subscription error pauses for a fixed time, and a usage limit pauses until the reset time in the text. An account
// is an account notification that is not the Claude subscription.
export const PauseTrigger = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("error"),
    error: PauseError,
    hint: Schema.NullOr(Schema.BigIntFromString),
  }),
  Schema.Struct({
    kind: Schema.Literal("reply"),
    text: Schema.String,
    subscription: Schema.Boolean,
  }),
  Schema.Struct({ kind: Schema.Literal("account") }),
]);

// hasChat tells that the session has its own chat. chat is the chat of its Workstream. subject names the session in the
// message of a session with no chat. moves tells that the task of the session goes on another Harness.
export const PauseSession = Schema.Struct({
  hasChat: Schema.Boolean,
  chat: Schema.Struct({
    organization: Schema.String,
    repository: Schema.String,
    workstream: Schema.Int,
  }),
  subject: Schema.String,
  account: Schema.String,
  moves: Schema.Boolean,
});

// A request with no session pauses the Harness with no chat message.
export const PauseRequest = Schema.Struct({
  harness: Schema.String,
  trigger: PauseTrigger,
  session: Schema.NullOr(PauseSession),
});

// paused is false when the trigger is no usage limit. until is the end of the pause as RFC 3339 text.
export const PauseAnswer = Schema.Struct({
  paused: Schema.Boolean,
  until: Schema.NullOr(Schema.String),
});

export const RoleHarnesses = Schema.Struct({
  role: Schema.String,
  harnesses: Schema.Array(Schema.String),
});

// roles are the Roles whose session leaves the wait when its Harness is not one of the Harnesses of its Role. followsRole
// is false for a session with a setting of its task or Workstream: it never moves. epoch is the epoch of the last
// answer, or an empty text.
export const WaitForPause = Schema.Struct({
  session: Schema.Int,
  harness: Schema.String,
  role: Schema.String,
  followsRole: Schema.Boolean,
  roles: Schema.Array(RoleHarnesses),
  since: Schema.Int,
  epoch: Schema.String,
});

export const PauseWait = Schema.Struct({
  version: Schema.Int,
  epoch: Schema.String,
  moved: Schema.Boolean,
  pause: Schema.NullOr(Schema.Struct({ until: Schema.String, reason: Schema.String })),
});

export const ForgetPauseWaiter = Schema.Struct({ session: Schema.Int });

export const MovePauseWaiters = Schema.Struct({ roles: Schema.Array(RoleHarnesses) });

// held tells that the binding has an access hold.
export const FreeBindingRequest = Schema.Struct({
  harness: Schema.String,
  bindings: Schema.Array(Schema.Struct({ harness: Schema.String, held: Schema.Boolean })),
});

export const FreeBindingAnswer = Schema.Struct({ free: Schema.Boolean });

const done = Schema.Struct({});

export class PauseControlApiGroup extends HttpApiGroup.make("pauseControl").add(
  HttpApiEndpoint.post("pause", "/internal/pauses/pause", {
    payload: PauseRequest,
    success: PauseAnswer,
    error: [PauseFailedBody, DatabaseError],
  }),
  HttpApiEndpoint.post("waitForPause", "/internal/pauses/wait", {
    payload: WaitForPause,
    success: PauseWait,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("forgetPauseWaiter", "/internal/pauses/forget", {
    payload: ForgetPauseWaiter,
    success: done,
  }),
  HttpApiEndpoint.post("movePauseWaiters", "/internal/pauses/move", {
    payload: MovePauseWaiters,
    success: done,
  }),
  HttpApiEndpoint.post("endDuePauses", "/internal/pauses/end-due", {
    payload: Schema.Struct({ now: Schema.DateTimeUtcFromString }),
    success: done,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("notifyPauses", "/internal/pauses/notify", { success: done }),
  HttpApiEndpoint.post("endAuthPause", "/internal/pauses/end-auth", {
    success: done,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("hasFreeBinding", "/internal/pauses/has-free-binding", {
    payload: FreeBindingRequest,
    success: FreeBindingAnswer,
    error: DatabaseError,
  }),
) {}
