import { Effect, Option } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Comments } from "../Comments.ts";
import { Api } from "./Api.ts";

export const CommentsHandlers = HttpApiBuilder.group(
  Api,
  "comments",
  Effect.fn(function* (handlers) {
    const comments = yield* Comments;

    return handlers
      .handle("issueComments", ({ payload }) =>
        comments.issueComments(payload.repository, Option.fromUndefinedOr(payload.issuesSince)),
      )
      .handle("reviewComments", ({ payload }) =>
        comments.reviewComments(payload.repository, Option.fromUndefinedOr(payload.issuesSince)),
      );
  }),
);
