import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";

export const CommentUser = Schema.Struct({
  login: Schema.String,
});

export const IssueComment = Schema.Struct({
  id: Schema.Int,
  issue_url: Schema.String,
  html_url: Schema.String,
  user: Schema.NullOr(CommentUser),
  body: Schema.String,
  created_at: Schema.String,
  updated_at: Schema.String,
  performed_via_github_app: Schema.optional(Schema.NullOr(Schema.Struct({ slug: Schema.String }))),
});

export const ReviewComment = Schema.Struct({
  id: Schema.Int,
  pull_request_url: Schema.String,
  html_url: Schema.optional(Schema.String),
  user: Schema.NullOr(CommentUser),
  body: Schema.String,
  created_at: Schema.String,
  updated_at: Schema.String,
  path: Schema.String,
  line: Schema.optional(Schema.NullOr(Schema.Int)),
  in_reply_to_id: Schema.optional(Schema.Int),
  original_commit_id: Schema.String,
});

export const CommentsRequest = Schema.Struct({
  repository: Schema.String,
  issuesSince: Schema.optional(Schema.DateTimeUtcFromString),
});

export const CommentCursor = Schema.Struct({
  since: Schema.NullOr(Schema.String),
  etag: Schema.NullOr(Schema.String),
});

export const IssueCommentsResponse = Schema.Struct({
  comments: Schema.Record(Schema.String, Schema.Array(IssueComment)),
  cursor: CommentCursor,
});

export const ReviewCommentsResponse = Schema.Struct({
  comments: Schema.Record(Schema.String, Schema.Array(ReviewComment)),
  cursor: CommentCursor,
});

export class CommentsApiGroup extends HttpApiGroup.make("comments").add(
  HttpApiEndpoint.post("issueComments", "/internal/comments/issues", {
    payload: CommentsRequest,
    success: IssueCommentsResponse,
    error: [GitHubError, UnknownRepository, DatabaseError],
  }),
  HttpApiEndpoint.post("reviewComments", "/internal/comments/reviews", {
    payload: CommentsRequest,
    success: ReviewCommentsResponse,
    error: [GitHubError, UnknownRepository, DatabaseError],
  }),
) {}
