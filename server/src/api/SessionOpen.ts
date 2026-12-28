import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { Harness, SessionFailed, SessionMcpServer } from "./Sessions.ts";
import { SlotChoices, SlotWait } from "./Slots.ts";

// The fields of the Spec of a session that the open, the slot wait and the steps of the session need. issue and parent are
// null for none, and task is 0 for none.
export const OpenSpec = Schema.Struct({
  role: Schema.String,
  organization: Schema.String,
  repository: Schema.String,
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
  issue: Schema.NullOr(Schema.Int),
  parent: Schema.NullOr(Schema.Int),
  task: Schema.Int,
  dir: Schema.String,
});

export const OpenBinding = Schema.Struct({
  harness: Harness,
  model: Schema.String,
  effort: Schema.String,
  context: Schema.Int,
});

// worker tells that the Role is a Worker, which the drain counts when it takes its slot. tracked tells that the caller
// counted the session in the drain.
export const AddSession = Schema.Struct({
  spec: OpenSpec,
  binding: OpenBinding,
  worker: Schema.Boolean,
  tracked: Schema.Boolean,
});

// refused tells that the drain is sealed, so no row was added.
export const AddedSession = Schema.Struct({
  refused: Schema.Boolean,
  session: Schema.Int,
});

export const WaitSlot = Schema.Struct({
  spec: OpenSpec,
  binding: OpenBinding,
  worker: Schema.Boolean,
  since: Schema.String,
});

// left tells that the task of the session left the queue.
export const SlotWaited = Schema.Struct({ left: Schema.Boolean });

// startReason is the queue reason that the session shows while its Harness starts. agentsAddr is the address of the MCP host. toolsTimeout and startTimeout are in milliseconds. maxRestarts is the
// number of times that a Claude Code session without tools/list gets a new Harness.
export const OpenSession = Schema.Struct({
  spec: OpenSpec,
  binding: OpenBinding,
  shortCache: Schema.Boolean,
  chrome: Schema.Boolean,
  startReason: Schema.String,
  agentsAddr: Schema.String,
  dataDir: Schema.String,
  toolsTimeout: Schema.Int,
  startTimeout: Schema.Int,
  maxRestarts: Schema.Int,
});

// key is the MCP key of the session. updates is the number of update events and auth events that the agent wrote before
// the configure answered.
export const OpenedSession = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  images: Schema.Boolean,
  steering: Schema.Boolean,
  updates: Schema.Int,
});

export const CountSession = Schema.Struct({
  mode: Schema.Literals(["count", "uncount", "draining"]),
});

// counted is false when the session must count again after seal.
export const Counted = Schema.Struct({ counted: Schema.Boolean });

export const UncountedSessions = Schema.Struct({ sessions: Schema.Array(Schema.Int) });

export const SlotStarted = Schema.Struct({ ci: Schema.Boolean });

// drain is the wait that a Worker shows while the drain holds it. draining, startOff, paused and noAccess are the waits
// that hold the session, or null.
export const SlotInputs = Schema.Struct({
  ci: Schema.Boolean,
  followsRole: Schema.Boolean,
  drain: SlotWait,
  draining: Schema.NullOr(SlotWait),
  startOff: Schema.NullOr(SlotWait),
  paused: Schema.NullOr(SlotWait),
  noAccess: Schema.NullOr(SlotWait),
  queue: Schema.Array(
    Schema.Struct({ id: Schema.Int, queuedAt: Schema.String, ci: Schema.Boolean }),
  ),
  maxes: Schema.Record(Schema.String, Schema.Int),
  slots: Schema.NullOr(SlotChoices),
});

export const OpenInputs = Schema.Struct({
  ghMark: Schema.String,
  servers: Schema.Array(SessionMcpServer),
});

const id = { id: Schema.String };

export class SessionOpenApiGroup extends HttpApiGroup.make("sessionOpen").add(
  HttpApiEndpoint.post("addSession", "/internal/sessions/add", {
    payload: AddSession,
    success: AddedSession,
    error: [SessionFailed, DatabaseError],
  }),
  HttpApiEndpoint.post("waitSlot", "/internal/sessions/:id/wait-slot", {
    params: id,
    payload: WaitSlot,
    success: SlotWaited,
    error: [SessionFailed, DatabaseError],
  }),
  HttpApiEndpoint.post("countSession", "/internal/sessions/:id/count", {
    params: id,
    payload: CountSession,
    success: Counted,
    error: [SessionFailed, DatabaseError],
  }),
  HttpApiEndpoint.post("uncountedSessions", "/internal/sessions/uncounted", {
    success: UncountedSessions,
  }),
  HttpApiEndpoint.post("openSession", "/internal/sessions/:id/open", {
    params: id,
    payload: OpenSession,
    success: OpenedSession,
    error: [SessionFailed, DatabaseError],
  }),
) {}
