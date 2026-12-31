import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";

const done = Schema.Struct({});

export const RequestStart = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  by: Schema.String,
});

export const ClearStart = Schema.Struct({ repository: Schema.String, number: Schema.Int });

// copied tells that Go copied the issues of the repository.
export const UpgradeReadyStarts = Schema.Struct({
  repository: Schema.String,
  copied: Schema.Boolean,
});

export class IssueStartsApiGroup extends HttpApiGroup.make("issueStarts").add(
  HttpApiEndpoint.post("requestStart", "/internal/issues/request-start", {
    payload: RequestStart,
    success: Schema.Struct({ started: Schema.Boolean }),
    error: [GitHubError, UnknownRepository, DatabaseError],
  }),
  HttpApiEndpoint.post("clearStart", "/internal/issues/clear-start", {
    payload: ClearStart,
    success: done,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("upgradeReadyStarts", "/internal/issues/upgrade-ready-starts", {
    payload: UpgradeReadyStarts,
    success: done,
    error: [GitHubError, UnknownRepository, DatabaseError],
  }),
) {}
