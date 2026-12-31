import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { UsageSubject } from "./TurnUsage.ts";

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

export const AgentPrompt = Schema.Struct({
  text: Schema.String,
  images: Schema.Array(PromptImage),
  watch: Schema.optional(PromptWatch),
});

// hung tells that the watch sent the cancel after a turn with no activity and stopped the wait for the response. The stop
// reason is then empty.
export const AgentPrompted = Schema.Struct({
  hung: Schema.Boolean,
  stopReason: Schema.String,
  usage: Schema.optional(Schema.Json),
  meta: Schema.optional(Schema.Json),
});

export const MoveSession = Schema.Struct({ session: Schema.Int });

export const AgentSteer = Schema.Struct({ text: Schema.String, startTimeout: Schema.Int });

export const AgentSteered = Schema.Struct({ injected: Schema.Boolean });

// The limits are in milliseconds. maxRetries is the number of retry prompts that a session gets.
export const TurnLimits = Schema.Struct({
  hangTimeout: Schema.Int,
  backgroundTimeout: Schema.Int,
  absorbTimeout: Schema.Int,
  startTimeout: Schema.Int,
  maxRetries: Schema.Int,
});

// retry is the retry prompt of the Role. It is also the prompt of a check. hangFor, backgroundFor and absorbFor are the
// times of the limits as the notes show them.
export const TurnTexts = Schema.Struct({
  retry: Schema.String,
  hangFor: Schema.String,
  backgroundFor: Schema.String,
  absorbFor: Schema.String,
});

// PromptTurn is one Prompt of a session: the loop of the retries, the pauses and the autonomous turns. followsRole tells
// that the session got its binding from its Role, so a pause can move it. subject and dir are the fields of the usage row
// of the turn.
export const PromptTurn = Schema.Struct({
  text: Schema.String,
  images: Schema.Array(PromptImage),
  followsRole: Schema.Boolean,
  dir: Schema.String,
  subject: UsageSubject,
  limits: TurnLimits,
  texts: TurnTexts,
});

// outcome is "moved" when the Role of the session changed its Harness while the session waited for a pause, and "hung"
// when the agent had no activity after the last retry. cannotDo is the reason of the cannot_do call of the last turn, or "".
// updates is the number of update events and auth events that the session handled. The updates route has sent them all
// when its client has counted that many events.
export const PromptedTurn = Schema.Struct({
  outcome: Schema.Literals(["done", "moved", "hung"]),
  cannotDo: Schema.String,
  updates: Schema.Int,
});

// running tells that a turn sends a prompt. A steer while no turn sends a prompt changes nothing.
export const SteerTurn = Schema.Struct({ text: Schema.String, startTimeout: Schema.Int });

export const SteeredTurn = Schema.Struct({ running: Schema.Boolean, injected: Schema.Boolean });

// The route answers never: Go ends the request to end the loop. row is the session row of the new details.
export const ResendDetails = Schema.Struct({
  row: Schema.Int,
  steering: Schema.Boolean,
  detailsPrefix: Schema.String,
  startTimeout: Schema.Int,
});

// sending limits the cancel to a turn that sends a prompt.
export const CancelTurn = Schema.Struct({ sending: Schema.Boolean });

// A request stops the turn that runs. While no turn runs, or while a prompt waits for a pause, it only marks the stop, so
// no prompt goes out and no cancel reaches an autonomous turn. A take clears the mark.
export const StopTurn = Schema.Struct({ action: Schema.Literals(["request", "take"]) });

// A set gives the message that gets its delivery time at the first work update of the next turn, or 0 for no message. A
// deliver gives the message its delivery time now.
export const DeliveryTurn = Schema.Struct({
  action: Schema.Literals(["set", "deliver"]),
  message: Schema.Int,
});

export const WaitPause = Schema.Struct({
  harness: Schema.String,
  role: Schema.String,
  followsRole: Schema.Boolean,
});

export const PauseWaited = Schema.Struct({ outcome: Schema.Literals(["done", "moved"]) });

// A set gives the reason of the cannot_do call and ends the background state. A read gives the reason of the last turn, or "".
export const CannotDoTurn = Schema.Struct({
  action: Schema.Literals(["set", "read"]),
  reason: Schema.String,
});

export const CannotDid = Schema.Struct({ reason: Schema.String });

// The new details of the Owner that wait for the next prompt. A push adds text and wakes a waitWake. A take gives the
// details and clears them. A set replaces them with details. A restore puts text before them. A steered removes details
// from the front when they are there. The answer has the details after the change, or the details that a take took.
export const DetailsTurn = Schema.Struct({
  action: Schema.Literals(["read", "push", "take", "set", "restore", "steered"]),
  text: Schema.String,
  details: Schema.Array(Schema.String),
});

export const DetailsTurned = Schema.Struct({ details: Schema.Array(Schema.String) });

// timeout is in milliseconds.
export const WakeTurn = Schema.Struct({ timeout: Schema.Int });

export const WokeTurn = Schema.Struct({ woke: Schema.Boolean });

// saving tells that the prompt is the save prompt of a chat that closes, which waits for no pause.
export const SavingTurn = Schema.Struct({
  action: Schema.Literals(["set", "read"]),
  saving: Schema.Boolean,
});

export const SavedTurn = Schema.Struct({ saving: Schema.Boolean });

// waiting tells that a background task runs and no new details wait.
export const BackgroundTurn = Schema.Struct({});

// interval and timeout are in milliseconds. note is the Transcript note that ends the wait after the timeout.
export const BackgroundWait = Schema.Struct({
  turn: PromptTurn,
  interval: Schema.Int,
  timeout: Schema.Int,
  note: Schema.String,
});

export const BackgroundedTurn = Schema.Struct({
  background: Schema.Boolean,
  waiting: Schema.Boolean,
});

// open is the first event of the updates stream, so the HTTP server writes the response headers before the agent writes any event.
// An update event comes after the server wrote the Transcript row of the update. limited tells that
// the turn of the session is limited after the update, so the message chunks that follow are the raw text of the limit.
export const SessionEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("open") }),
  Schema.Struct({
    type: Schema.Literal("update"),
    params: Schema.Json,
    late: Schema.Boolean,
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
const turnErrors = [SessionFailed, SessionNotFound, DatabaseError];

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
    payload: PromptTurn,
    success: PromptedTurn,
    error: turnErrors,
  }),
  HttpApiEndpoint.post("steerSession", "/internal/sessions/:id/steer", {
    params: id,
    payload: SteerTurn,
    success: SteeredTurn,
    error: turnErrors,
  }),
  HttpApiEndpoint.post("resendDetailsSession", "/internal/sessions/:id/resend-details", {
    params: id,
    payload: ResendDetails,
    success: done,
    error: turnErrors,
  }),
  HttpApiEndpoint.post("cancelSession", "/internal/sessions/:id/cancel", {
    params: id,
    payload: CancelTurn,
    success: done,
    error: turnErrors,
  }),
  HttpApiEndpoint.post("stopSession", "/internal/sessions/:id/stop", {
    params: id,
    payload: StopTurn,
    success: done,
    error: turnErrors,
  }),
  HttpApiEndpoint.post("deliverSession", "/internal/sessions/:id/delivery", {
    params: id,
    payload: DeliveryTurn,
    success: done,
    error: turnErrors,
  }),
  // The id is the row of a session that has no agent yet. The answer comes when the Harness has no pause.
  HttpApiEndpoint.post("waitPauseSession", "/internal/sessions/:id/wait-pause", {
    params: id,
    payload: WaitPause,
    success: PauseWaited,
    error: turnErrors,
  }),
  HttpApiEndpoint.post("cannotDoSession", "/internal/sessions/:id/cannot-do", {
    params: id,
    payload: CannotDoTurn,
    success: CannotDid,
    error: SessionNotFound,
  }),
  // The id of the next four routes is the row of the session. The state exists from the add of the row, before the agent
  // starts.
  HttpApiEndpoint.post("detailsSession", "/internal/sessions/:id/details", {
    params: id,
    payload: DetailsTurn,
    success: DetailsTurned,
    error: SessionNotFound,
  }),
  HttpApiEndpoint.post("waitWakeSession", "/internal/sessions/:id/wait-wake", {
    params: id,
    payload: WakeTurn,
    success: WokeTurn,
    error: SessionNotFound,
  }),
  HttpApiEndpoint.post("savingSession", "/internal/sessions/:id/saving", {
    params: id,
    payload: SavingTurn,
    success: SavedTurn,
    error: SessionNotFound,
  }),
  HttpApiEndpoint.post("backgroundSession", "/internal/sessions/:id/background", {
    params: id,
    payload: BackgroundTurn,
    success: BackgroundedTurn,
    error: SessionNotFound,
  }),
  HttpApiEndpoint.post("waitBackgroundSession", "/internal/sessions/:id/wait-background", {
    params: id,
    payload: BackgroundWait,
    success: PromptedTurn,
    error: turnErrors,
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
