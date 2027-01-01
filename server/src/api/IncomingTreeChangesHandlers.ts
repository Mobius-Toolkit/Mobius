import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { IncomingTreeChanges } from "../IncomingTreeChanges.ts";
import { Api } from "./Api.ts";

export const IncomingTreeChangesHandlers = HttpApiBuilder.group(
  Api,
  "incomingTreeChanges",
  Effect.fn(function* (handlers) {
    const tree = yield* IncomingTreeChanges;

    return handlers
      .handle("treeIssueOf", ({ payload }) => tree.treeIssueOf(payload.repository, payload.number))
      .handle("subtreeIDs", ({ payload }) =>
        tree.subtreeIDs(payload.root).pipe(Effect.map((ids) => ({ ids }))),
      )
      .handle("applyBlockers", ({ payload }) =>
        tree
          .applyBlockers(payload.repository, payload.change, payload.trusted)
          .pipe(Effect.catchTag("GoSocketError", Effect.die)),
      )
      .handle("applyParent", ({ payload }) =>
        tree
          .applyParent(payload.repository, payload.change, payload.trusted)
          .pipe(Effect.catchTag("GoSocketError", Effect.die)),
      )
      .handle("applyTreeIssue", ({ payload }) =>
        tree
          .applyTreeIssue(payload.repository, payload.change, payload.trusted)
          .pipe(Effect.catchTag("GoSocketError", Effect.die)),
      );
  }),
);
