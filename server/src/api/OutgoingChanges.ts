import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";

const done = Schema.Struct({});
const errors = DatabaseError;

export const SendAll = Schema.Struct({ repository: Schema.String });
export const SendNow = Schema.Struct({ repository: Schema.String, id: Schema.Int });
export const SendPending = Schema.Struct({ repository: Schema.String, number: Schema.Int });
export const SendIssueCreate = Schema.Struct({
  repository: Schema.String,
  issue: Schema.Int,
  change: Schema.Int,
});
export const PostComment = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  text: Schema.String,
  once: Schema.Boolean,
});
export const LinkSentApproval = Schema.Struct({ task: Schema.Int });

export class OutgoingChangesApiGroup extends HttpApiGroup.make("outgoingChanges").add(
  HttpApiEndpoint.post("sendAll", "/internal/outgoing/send", {
    payload: SendAll,
    success: done,
    error: errors,
  }),
  HttpApiEndpoint.post("sendNow", "/internal/outgoing/send-now", {
    payload: SendNow,
    success: done,
    error: errors,
  }),
  HttpApiEndpoint.post("sendPending", "/internal/outgoing/send-pending", {
    payload: SendPending,
    success: done,
    error: errors,
  }),
  HttpApiEndpoint.post("sendIssueCreate", "/internal/outgoing/send-issue-create", {
    payload: SendIssueCreate,
    success: done,
    error: errors,
  }),
  HttpApiEndpoint.post("postComment", "/internal/outgoing/post-comment", {
    payload: PostComment,
    success: done,
    error: errors,
  }),
  HttpApiEndpoint.post("linkSentApproval", "/internal/outgoing/link-sent-approval", {
    payload: LinkSentApproval,
    success: done,
    error: DatabaseError,
  }),
) {}
