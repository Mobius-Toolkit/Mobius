import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { CopyTree } from "../CopyTree.ts";
import { Api } from "./Api.ts";

export const CopyTreeHandlers = HttpApiBuilder.group(
  Api,
  "copyTree",
  Effect.fn(function* (handlers) {
    const copyTree = yield* CopyTree;

    return handlers.handle("sync", ({ payload }) =>
      copyTree.syncTrees(payload.repository).pipe(Effect.map((changed) => ({ changed }))),
    );
  }),
);
