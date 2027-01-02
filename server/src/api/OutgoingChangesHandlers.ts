import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { OutgoingChanges } from "../OutgoingChanges.ts";
import { Api } from "./Api.ts";

export const OutgoingChangesHandlers = HttpApiBuilder.group(
  Api,
  "outgoingChanges",
  Effect.fn(function* (handlers) {
    const outgoing = yield* OutgoingChanges;

    return handlers
      .handle("sendAll", ({ payload }) =>
        outgoing
          .sendAll(payload.repository)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("sendNow", ({ payload }) =>
        outgoing
          .sendNow(payload.repository, payload.id)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("sendPending", ({ payload }) =>
        outgoing
          .sendPending(payload.repository, payload.number)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("sendIssueCreate", ({ payload }) =>
        outgoing
          .sendIssueCreateNow(payload.repository, payload.issue, payload.change)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("postComment", ({ payload }) =>
        (payload.once
          ? outgoing.postCommentOnce(payload.repository, payload.number, payload.text)
          : outgoing.postComment(payload.repository, payload.number, payload.text)
        ).pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("linkSentApproval", ({ payload }) =>
        outgoing.linkSentApproval(payload.task).pipe(Effect.as({})),
      );
  }),
);
