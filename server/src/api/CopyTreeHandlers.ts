import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { CopyTree } from "../CopyTree.ts";
import { Api } from "./Api.ts";

export const CopyTreeHandlers = HttpApiBuilder.group(
  Api,
  "copyTree",
  Effect.fn(function* (handlers) {
    const copyTree = yield* CopyTree;

    return handlers
      .handle("sync", ({ payload }) =>
        copyTree
          .syncTrees(payload.repository, payload.mode, payload.hasTree, payload.broken)
          .pipe(Effect.map((changed) => ({ changed }))),
      )
      .handle("copySubtree", ({ payload }) =>
        copyTree
          .copySubtree(
            payload.workstreamRepository,
            payload.workstream,
            payload.rootRepository,
            payload.root,
          )
          .pipe(Effect.map(() => ({}))),
      )
      .handle("closeRow", ({ payload }) =>
        copyTree.closeRow(
          payload.repository,
          payload.number,
          payload.reason,
          payload.stateChange,
          payload.at,
        ),
      )
      .handle("removeClosedTree", ({ payload }) =>
        copyTree.removeClosedTree(payload.repository, payload.number).pipe(Effect.map(() => ({}))),
      )
      .handle("reopen", ({ payload }) =>
        copyTree.reopen(payload.repository, payload.issue, payload.copy),
      )
      .handle("add", ({ payload }) => copyTree.add(payload.repository, payload.issue, payload.copy))
      .handle("remove", ({ payload }) => copyTree.remove(payload.repository, payload.number));
  }),
);
