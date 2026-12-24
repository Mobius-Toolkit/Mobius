import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { SessionReplies } from "../SessionReplies.ts";
import { Api } from "./Api.ts";

export const SessionRepliesHandlers = HttpApiBuilder.group(
  Api,
  "sessionReplies",
  Effect.fn(function* (handlers) {
    const replies = yield* SessionReplies;

    return handlers
      .handle("beginReply", ({ payload }) => replies.begin(payload.session).pipe(Effect.as({})))
      .handle("setReplyAuthor", ({ payload }) =>
        replies
          .setAuthor(payload.session, payload.author, {
            organization: payload.organization,
            repository: payload.repository,
            workstream: payload.workstream,
          })
          .pipe(Effect.as({})),
      )
      .handle("replyState", ({ payload }) => replies.read(payload.session));
  }),
);
