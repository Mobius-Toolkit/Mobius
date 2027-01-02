import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";
import { RecordKind } from "./IssueCreate.ts";

export const MaintenanceRequest = Schema.Struct({ organization: Schema.String });

// number is 0 when the organization has no open maintenance Workstream. refusal is not empty when Mobius finds no issue
// repository for the organization.
export const Maintenance = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  refusal: Schema.String,
});

export const CreateRecordIssue = Schema.Struct({
  repository: Schema.String,
  title: Schema.String,
  body: Schema.String,
  start: Schema.Boolean,
  kind: RecordKind,
  id: Schema.Int,
});

export const RecordIssueStatus = Schema.Literals(["created", "no-workstream", "refused"]);

export class RecordIssuesApiGroup extends HttpApiGroup.make("recordIssues").add(
  HttpApiEndpoint.post("maintenance", "/internal/record-issues/maintenance", {
    payload: MaintenanceRequest,
    success: Maintenance,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("createRecordIssue", "/internal/record-issues/create", {
    payload: CreateRecordIssue,
    success: Schema.Struct({ status: RecordIssueStatus }),
    error: [GitHubError, UnknownRepository, DatabaseError],
  }),
) {}
