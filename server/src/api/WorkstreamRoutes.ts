import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { BadRequestBody, QueryErrors } from "./Usage.ts";
import { Envelope, errorBody } from "./Wire.ts";

export class WorkstreamConflict extends Schema.TaggedError<WorkstreamConflict>()(
  "WorkstreamConflict",
  { error: Schema.String },
) {}
export const WorkstreamConflictBody = errorBody("WorkstreamConflict", WorkstreamConflict, 409);

export const AutopilotLevel = Schema.Literals(["off", "start", "merge", "start_and_merge"]);

export const Workstream = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  title: Schema.String,
  brief: Schema.String,
  autopilot: AutopilotLevel,
  evergreen: Schema.Boolean,
  allTasksClosed: Schema.Boolean,
  reportedFinished: Schema.Boolean,
  readyToMerge: Schema.Boolean,
  openTodos: Schema.Int,
});

// A waiting Workstream has no GitHub issue yet. id is only the key of a list row.
export const WaitingWorkstream = Schema.Struct({
  id: Schema.Int,
  repository: Schema.String,
  title: Schema.String,
  evergreen: Schema.Boolean,
});

export const ClosureItem = Schema.Struct({
  kind: Schema.Literals(["issue", "pullRequest"]),
  repository: Schema.String,
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
});

// own is true when the Workstream has its own setting, and false when the binding comes from the Role.
export const NextSetting = Schema.Struct({
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  own: Schema.Boolean,
});

export const WorkstreamDetails = Schema.Struct({
  createdAt: Schema.String,
  completedTasks: Schema.Int,
  openTasks: Schema.Int,
  evergreen: Schema.Boolean,
  maintenance: Schema.Boolean,
  skills: Schema.Boolean,
  lead: NextSetting,
  operator: NextSetting,
  implementer: NextSetting,
  mcpServers: Schema.Array(Schema.Int),
});

const RecordBody = Schema.Struct({ record: Schema.String });

const WorkstreamPath = {
  owner: Schema.String,
  name: Schema.String,
  number: Schema.NumberFromString.pipe(Schema.decodeTo(Schema.Int)),
};

const errors = [BadRequestBody, WorkstreamConflictBody, DatabaseError];

export class WorkstreamRoutesApiGroup extends HttpApiGroup.make("workstreamRoutes")
  .add(
    HttpApiEndpoint.get("listWorkstreams", "/api/workstreams", {
      success: Envelope(Schema.Array(Workstream)),
      error: DatabaseError,
    }),
    HttpApiEndpoint.get("listWaitingWorkstreams", "/api/workstreams/waiting", {
      success: Envelope(Schema.Array(WaitingWorkstream)),
      error: DatabaseError,
    }),
    HttpApiEndpoint.put("setAutopilot", "/api/workstreams/:owner/:name/:number/autopilot", {
      params: WorkstreamPath,
      payload: Schema.Struct({ level: AutopilotLevel }),
      success: RecordBody,
      error: errors,
    }),
    HttpApiEndpoint.put("setEvergreen", "/api/workstreams/:owner/:name/:number/evergreen", {
      params: WorkstreamPath,
      payload: Schema.Struct({ on: Schema.Boolean }),
      success: RecordBody,
      error: errors,
    }),
    HttpApiEndpoint.post("completeWorkstream", "/api/workstreams/:owner/:name/:number/complete", {
      params: WorkstreamPath,
      success: RecordBody,
      error: errors,
    }),
    HttpApiEndpoint.get("getWorkstreamDetails", "/api/workstreams/:owner/:name/:number/details", {
      params: WorkstreamPath,
      success: Envelope(WorkstreamDetails),
      error: errors,
    }),
    HttpApiEndpoint.get("workstreamClosure", "/api/workstreams/:owner/:name/:number/closure", {
      params: WorkstreamPath,
      success: Envelope(Schema.Array(ClosureItem)),
      error: errors,
    }),
    HttpApiEndpoint.post("closeWorkstream", "/api/workstreams/:owner/:name/:number/close", {
      params: WorkstreamPath,
      success: RecordBody,
      error: errors,
    }),
  )
  .middleware(QueryErrors) {}
