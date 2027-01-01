import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";

const done = Schema.Struct({});
const Repository = Schema.Struct({ repository: Schema.String });

export const RecordCheckTimeout = Schema.Struct({
  repository: Schema.String,
  taskIssue: Schema.Int,
  session: Schema.Int,
  timeout: Schema.String,
  output: Schema.String,
  worktree: Schema.String,
});

export const RecordInitFailure = Schema.Struct({
  repository: Schema.String,
  taskIssue: Schema.Int,
  session: Schema.Int,
  commit: Schema.String,
  result: Schema.String,
  output: Schema.String,
  worktree: Schema.String,
});

// now and updatedAfter are times of the engine clock in the format RFC 3339 with nanoseconds.
export const EndCiFailures = Schema.Struct({
  repository: Schema.String,
  now: Schema.String,
  updatedAfter: Schema.String,
});

export const WaitingPlace = Schema.Struct({
  pullRequest: Schema.Int,
  head: Schema.String,
  branchUpdatedAt: Schema.String,
});

// updated has the pull requests whose branch got an update. waiting has the places of an ended record whose branch got an
// update earlier. errors has the text of each step that failed.
export const EndCiFailuresResult = Schema.Struct({
  updated: Schema.Array(Schema.Int),
  waiting: Schema.Array(WaitingPlace),
  errors: Schema.Array(Schema.String),
});

const failures = [GitHubError, UnknownRepository, DatabaseError];

export class FailureRecordsApiGroup extends HttpApiGroup.make("failureRecords").add(
  HttpApiEndpoint.post("recordCheckTimeout", "/internal/failure-records/check-timeout", {
    payload: RecordCheckTimeout,
    success: done,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("recordInitFailure", "/internal/failure-records/init-failure", {
    payload: RecordInitFailure,
    success: done,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("checkTimeoutIssue", "/internal/failure-records/check-timeout-issue", {
    payload: Repository,
    success: done,
    error: failures,
  }),
  HttpApiEndpoint.post("initFailureIssue", "/internal/failure-records/init-failure-issue", {
    payload: Schema.Struct({ repository: Schema.String, timeLimit: Schema.String }),
    success: done,
    error: failures,
  }),
  HttpApiEndpoint.post("ciFailureIssues", "/internal/failure-records/ci-failure-issues", {
    payload: Repository,
    success: done,
    error: failures,
  }),
  HttpApiEndpoint.post("endCiFailures", "/internal/failure-records/end-ci-failures", {
    payload: EndCiFailures,
    success: EndCiFailuresResult,
    error: failures,
  }),
) {}
