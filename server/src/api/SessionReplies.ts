import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

const bySession = Schema.Struct({ session: Schema.Int });

// author is empty when the reply text goes only to the Transcript.
export const SetReplyAuthor = Schema.Struct({
  session: Schema.Int,
  author: Schema.String,
  organization: Schema.String,
  repository: Schema.String,
  workstream: Schema.Int,
});

export const ReplyState = Schema.Struct({
  text: Schema.String,
  hasChat: Schema.Boolean,
});

export class SessionRepliesApiGroup extends HttpApiGroup.make("sessionReplies").add(
  HttpApiEndpoint.post("beginReply", "/internal/replies/begin", {
    payload: bySession,
    success: Schema.Struct({}),
  }),
  HttpApiEndpoint.post("setReplyAuthor", "/internal/replies/author", {
    payload: SetReplyAuthor,
    success: Schema.Struct({}),
  }),
  HttpApiEndpoint.post("replyState", "/internal/replies/state", {
    payload: bySession,
    success: ReplyState,
  }),
) {}
