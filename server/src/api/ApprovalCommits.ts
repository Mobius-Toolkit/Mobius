import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { errorBody } from "./Wire.ts";

export class ApprovalCommitsFailed extends Schema.TaggedError<ApprovalCommitsFailed>()(
  "ApprovalCommitsFailed",
  { error: Schema.String },
) {}
export const ApprovalCommitsFailedBody = errorBody(
  "ApprovalCommitsFailed",
  ApprovalCommitsFailed,
  502,
);

// approvedHead is empty when no head has an approval. hasReport tells that the task has the report of the Lead.
export const ApprovedHeadRequest = Schema.Struct({
  repository: Schema.String,
  pullRequest: Schema.Int,
  head: Schema.String,
  approvedHead: Schema.String,
  hasReport: Schema.Boolean,
});

export const ApprovedHeadAnswer = Schema.Struct({ text: Schema.String, again: Schema.Boolean });

export class ApprovalCommitsApiGroup extends HttpApiGroup.make("approvalCommits").add(
  HttpApiEndpoint.post("approvedHead", "/internal/approval-commits/approved-head", {
    payload: ApprovedHeadRequest,
    success: ApprovedHeadAnswer,
    error: ApprovalCommitsFailedBody,
  }),
) {}
