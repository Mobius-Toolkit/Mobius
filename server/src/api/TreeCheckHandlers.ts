import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { TreeCheck } from "../TreeCheck.ts";
import { Api } from "./Api.ts";

export const TreeCheckHandlers = HttpApiBuilder.group(
  Api,
  "treeCheck",
  Effect.fn(function* (handlers) {
    const treeCheck = yield* TreeCheck;

    return handlers
      .handle("check", ({ payload }) =>
        treeCheck
          .check(payload.repository, payload.forceWalk)
          .pipe(Effect.map((touched) => ({ touched }))),
      )
      .handle("addedSubIssues", ({ payload }) =>
        treeCheck
          .addedSubIssues(payload.repository, payload.workstream, payload.from, payload.parent)
          .pipe(Effect.map((subIssues) => ({ subIssues }))),
      )
      .handle("appAddedIssues", ({ payload }) =>
        treeCheck
          .appAddedIssues(payload.repository, payload.workstream, payload.issues)
          .pipe(Effect.map((added) => ({ added }))),
      );
  }),
);
