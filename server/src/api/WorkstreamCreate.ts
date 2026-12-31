import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";

// action is the id of the approved action that runs the create, or 0 when no approval runs it.
export const AddWorkstreamToCreate = Schema.Struct({
  repository: Schema.String,
  title: Schema.String,
  brief: Schema.String,
  evergreen: Schema.Boolean,
  maintenance: Schema.Boolean,
  skills: Schema.Boolean,
  action: Schema.Int,
});

export const SendWorkstreamCreate = Schema.Struct({
  repository: Schema.String,
  workstream: Schema.Int,
  change: Schema.Int,
});

// gone means that the row of the Workstream does not exist. waiting means that the change stays pending. refused means
// that GitHub refused the create. ready means that the issue exists and the row has its number. filled is true when
// this send wrote the number.
export const SendWorkstreamCreateAnswer = Schema.Struct({
  status: Schema.Literals(["gone", "waiting", "refused", "ready"]),
  number: Schema.Int,
  filled: Schema.Boolean,
});

export const DropWorkstreamCreate = Schema.Struct({
  workstream: Schema.Int,
  change: Schema.Int,
});

export class WorkstreamCreateApiGroup extends HttpApiGroup.make("workstreamCreate").add(
  HttpApiEndpoint.post("addWorkstreamToCreate", "/internal/workstreams/add-to-create", {
    payload: AddWorkstreamToCreate,
    success: Schema.Struct({ workstream: Schema.Int, change: Schema.Int }),
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("sendWorkstreamCreate", "/internal/workstreams/send-create", {
    payload: SendWorkstreamCreate,
    success: SendWorkstreamCreateAnswer,
    error: [GitHubError, UnknownRepository, DatabaseError],
  }),
  HttpApiEndpoint.post("dropWorkstreamCreate", "/internal/workstreams/drop-create", {
    payload: DropWorkstreamCreate,
    success: Schema.Struct({}),
    error: DatabaseError,
  }),
) {}
