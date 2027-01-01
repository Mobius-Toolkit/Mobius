import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Inbox } from "../Inbox.ts";
import { InboxItems } from "../InboxItems.ts";
import { Api } from "./Api.ts";

export const InboxHandlers = HttpApiBuilder.group(
  Api,
  "inbox",
  Effect.fn(function* (handlers) {
    const inbox = yield* Inbox;

    return handlers
      .handle("addInboxItem", ({ payload }) => inbox.add(payload))
      .handle("askQuestion", ({ payload }) =>
        inbox.ask(payload).pipe(Effect.catchTag("GoSocketError", Effect.die)),
      )
      .handle("dismissInboxItem", ({ payload }) =>
        inbox.dismiss(payload.id).pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("dismissIssueItems", ({ payload }) =>
        inbox
          .dismissIssueItems(payload.repository, payload.issue, payload.kinds)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("openIssueItems", ({ payload }) =>
        inbox
          .openIssueItems(payload.repository, payload.issue, payload.kinds)
          .pipe(Effect.map((items) => ({ items }))),
      )
      .handle("hasOpenQuestion", ({ payload }) =>
        inbox
          .hasOpenQuestion(payload.repository, payload.issue)
          .pipe(Effect.map((has) => ({ has }))),
      )
      .handle("reopenStoppedItem", ({ payload }) =>
        inbox
          .reopenStoppedItem(payload.id)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("closeInboxItems", ({ payload }) =>
        inbox
          .close(payload.repository)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("mergingPullRequests", ({ payload }) =>
        inbox.mergingPullRequests(payload.repository).pipe(Effect.map((numbers) => ({ numbers }))),
      )
      .handle("openReadyItems", ({ payload }) =>
        inbox
          .openReadyItems(payload.repository, payload.issue)
          .pipe(Effect.map((items) => ({ items }))),
      )
      .handle("setMergeItems", ({ payload }) =>
        inbox
          .setMergeItems(
            payload.repository,
            payload.issue,
            payload.merging,
            payload.reason,
            payload.unchangedFrom,
          )
          .pipe(Effect.map((applied) => ({ applied }))),
      );
  }),
);

export const InboxItemsHandlers = HttpApiBuilder.group(
  Api,
  "inboxItems",
  Effect.fn(function* (handlers) {
    const items = yield* InboxItems;

    return handlers
      .handle("listInbox", () => items.list.pipe(Effect.map((data) => ({ data }))))
      .handle("dismissInboxItemByOwner", ({ params }) =>
        items.dismissByOwner(params.id).pipe(Effect.map((record) => ({ record }))),
      )
      .handle("sendInboxItemAgain", ({ params }) =>
        items.sendAgain(params.id).pipe(Effect.map((record) => ({ record }))),
      )
      .handle("mergeInboxItem", ({ params }) => items.merge(params.id))
      .handle("doneInboxItem", ({ params, payload }) =>
        "note" in payload
          ? items.done(params.id, payload)
          : Effect.die("The server decodes a multipart request to its fields."),
      )
      .handle("answerInboxItem", ({ params, payload }) =>
        "text" in payload
          ? items.answer(params.id, payload)
          : Effect.die("The server decodes a multipart request to its fields."),
      )
      .handle("runAnswerLocked", ({ payload }) =>
        items.runLocked(payload.token).pipe(Effect.as({})),
      )
      .handle("formatInboxItem", ({ payload }) => items.format(payload.id));
  }),
);
