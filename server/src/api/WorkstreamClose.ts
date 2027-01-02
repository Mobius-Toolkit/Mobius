import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";

const Workstream = Schema.Struct({ repository: Schema.String, number: Schema.Int });

const errors = [DatabaseError, GitHubError, UnknownRepository];

export class WorkstreamCloseApiGroup extends HttpApiGroup.make("workstreamClose").add(
  HttpApiEndpoint.post("closeUncopiedSubIssues", "/internal/workstream-close/close-uncopied", {
    payload: Workstream,
    success: Schema.Struct({}),
    error: errors,
  }),
  HttpApiEndpoint.post("closeWorkstream", "/internal/workstream-close/close", {
    payload: Workstream,
    success: Schema.Struct({}),
    error: errors,
  }),
  HttpApiEndpoint.post("closeTreeIssue", "/internal/workstream-close/close-tree-issue", {
    payload: Schema.Struct({
      repository: Schema.String,
      number: Schema.Int,
      reason: Schema.Literals(["completed", "not_planned"]),
    }),
    success: Schema.Struct({}),
    error: errors,
  }),
) {}
