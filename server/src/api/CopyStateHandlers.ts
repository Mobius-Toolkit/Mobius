import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { CopyState } from "../CopyState.ts";
import { Api } from "./Api.ts";

export const CopyStateHandlers = HttpApiBuilder.group(
  Api,
  "copyState",
  Effect.fn(function* (handlers) {
    const copyState = yield* CopyState;

    return handlers
      .handle("changeCopiedLabels", ({ payload }) =>
        copyState
          .changeCopiedLabels(payload.repository, payload.number, payload.add, payload.remove)
          .pipe(Effect.as({})),
      )
      .handle("isCopied", ({ payload }) =>
        copyState.isCopied(payload.repository).pipe(Effect.map((copied) => ({ copied }))),
      )
      .handle("breakCopy", ({ payload }) =>
        copyState.breakCopy(payload.repository).pipe(Effect.as({})),
      )
      .handle("forgetCopies", ({ payload }) =>
        copyState.forgetCopies(payload.repositories).pipe(Effect.as({})),
      )
      .handle("updateCopiedIssue", ({ payload }) =>
        copyState
          .updateCopiedIssue(
            payload.repository,
            payload.number,
            payload.author,
            payload.labels,
            payload.labelChanges,
          )
          .pipe(Effect.map((changed) => ({ changed }))),
      )
      .handle("copiedWorkstreamOf", ({ payload }) =>
        copyState.copiedWorkstreamOf(payload.repository, payload.number, payload.repositoryUrl),
      );
  }),
);
