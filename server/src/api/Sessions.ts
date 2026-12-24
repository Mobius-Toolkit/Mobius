import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

export const Harness = Schema.Literals(["claude-code", "antigravity", "devin", "dsh", "codex"]);

export const SessionPair = Schema.Struct({ name: Schema.String, value: Schema.String });

export const SessionMcpServer = Schema.Struct({
  name: Schema.String,
  url: Schema.String,
  headers: Schema.Array(SessionPair),
  command: Schema.String,
  args: Schema.Array(Schema.String),
  env: Schema.Array(SessionPair),
});

// session is the id of the sessions row. The Transcript rows of the updates have it. The limits are in milliseconds. A
// request that reaches its limit has failed with the text of StartTimeout.
export const StartSession = Schema.Struct({
  session: Schema.Int,
  harness: Harness,
  contextLimit: Schema.Int,
  shortCache: Schema.Boolean,
  chrome: Schema.Boolean,
  cwd: Schema.String,
  dataDir: Schema.String,
  mcpUrl: Schema.String,
  servers: Schema.Array(SessionMcpServer),
  ghTokenUrl: Schema.String,
  ghMark: Schema.String,
  portUrl: Schema.String,
  startTimeout: Schema.Int,
});

export const StartedSession = Schema.Struct({
  id: Schema.String,
  images: Schema.Boolean,
  steering: Schema.Boolean,
});

export const ConfigureSession = Schema.Struct({
  model: Schema.String,
  effort: Schema.String,
  startTimeout: Schema.Int,
});

// updates is the number of update events and auth events that the agent wrote before Configure answered. The updates
// route has sent them all when its client has counted that many events.
export const ConfiguredSession = Schema.Struct({
  updates: Schema.Int,
});

export const PromptImage = Schema.Struct({ mimeType: Schema.String, data: Schema.String });

// watch asks for the watch of the hang of the turn. session is the id of the sessions row, and the limits are in
// milliseconds. retries is the number of retry prompts that the session got. checkText is the prompt of a check, and
// checkNote and openCallNote are the texts of the notes that the watch adds to the Transcript.
export const PromptWatch = Schema.Struct({
  session: Schema.Int,
  retries: Schema.Int,
  hangTimeout: Schema.Int,
  backgroundTimeout: Schema.Int,
  startTimeout: Schema.Int,
  checkText: Schema.String,
  checkNote: Schema.String,
  openCallNote: Schema.String,
});

export const PromptSession = Schema.Struct({
  text: Schema.String,
  images: Schema.Array(PromptImage),
  watch: Schema.optional(PromptWatch),
});

// updates is the number of update events and auth events that the agent wrote before the response of the prompt. The
// updates route has sent them all when its client has counted that many events. hung tells that the watch sent the
// cancel after a turn with no activity and stopped the wait for the response. The stop reason is then empty.
export const PromptedSession = Schema.Struct({
  hung: Schema.Boolean,
  stopReason: Schema.String,
  usage: Schema.optional(Schema.Json),
  meta: Schema.optional(Schema.Json),
  updates: Schema.Int,
});

export const MoveSession = Schema.Struct({ session: Schema.Int });

export const SteerSession = Schema.Struct({ text: Schema.String, startTimeout: Schema.Int });

export const SteeredSession = Schema.Struct({ injected: Schema.Boolean });

// open is the first event of the updates stream, so the HTTP server writes the response headers before the agent writes any event.
// An update event comes after the server wrote the Transcript row of the update. chunk is the text of the row of the
// message chunk or the thought chunk that the update joined, and it is empty for each other update. limited tells that
// the turn of the session is limited after the update, so the message chunks that follow are the raw text of the limit.
export const SessionEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("open") }),
  Schema.Struct({
    type: Schema.Literal("update"),
    params: Schema.Json,
    late: Schema.Boolean,
    chunk: Schema.String,
    limited: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("auth"),
    kind: Schema.String,
    label: Schema.String,
    detail: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("end") }),
]);

export const AcpFailure = Schema.Struct({
  code: Schema.Int,
  message: Schema.String,
  data: Schema.optional(Schema.Json),
});

// error has no secret of a request. acp is the error of the agent, when the agent gave one. updates is the updates of
// ConfigureSession or PromptedSession, for a request that failed after some events.
export class SessionFailed extends Schema.TaggedError<SessionFailed>()(
  "SessionFailed",
  { error: Schema.String, acp: Schema.optional(AcpFailure), updates: Schema.optional(Schema.Int) },
  { httpApiStatus: 502 },
) {}

export class SessionNotFound extends Schema.TaggedError<SessionNotFound>()(
  "SessionNotFound",
  { error: Schema.String },
  { httpApiStatus: 404 },
) {}

const id = { id: Schema.String };
const done = Schema.Struct({});
const errors = [SessionFailed, SessionNotFound];

export class SessionsApiGroup extends HttpApiGroup.make("sessions").add(
  HttpApiEndpoint.post("startSession", "/internal/sessions", {
    payload: StartSession,
    success: StartedSession,
    error: SessionFailed,
  }),
  HttpApiEndpoint.post("configureSession", "/internal/sessions/:id/configure", {
    params: id,
    payload: ConfigureSession,
    success: ConfiguredSession,
    error: errors,
  }),
  HttpApiEndpoint.post("promptSession", "/internal/sessions/:id/prompt", {
    params: id,
    payload: PromptSession,
    success: PromptedSession,
    error: errors,
  }),
  HttpApiEndpoint.post("steerSession", "/internal/sessions/:id/steer", {
    params: id,
    payload: SteerSession,
    success: SteeredSession,
    error: errors,
  }),
  HttpApiEndpoint.post("cancelSession", "/internal/sessions/:id/cancel", {
    params: id,
    success: done,
    error: errors,
  }),
  HttpApiEndpoint.post("moveSession", "/internal/sessions/:id/move", {
    params: id,
    payload: MoveSession,
    success: done,
    error: SessionNotFound,
  }),
  HttpApiEndpoint.delete("closeSession", "/internal/sessions/:id", {
    params: id,
    success: done,
  }),
  // The body is one JSON SessionEvent in each line. The events of a session wait in a queue until a client reads them.
  HttpApiEndpoint.get("sessionUpdates", "/internal/sessions/:id/updates", {
    params: id,
    success: done,
    error: SessionNotFound,
  }),
) {}
