import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { TreeCheck } from "../TreeCheck.ts";
import { Api } from "./Api.ts";

export const TreeCheckHandlers = HttpApiBuilder.group(
  Api,
  "treeCheck",
  Effect.fn(function* (handlers) {
    const treeCheck = yield* TreeCheck;

    return handlers.handle("check", ({ payload }) =>
      treeCheck
        .check(payload.repository, payload.forceWalk)
        .pipe(Effect.map((touched) => ({ touched }))),
    );
  }),
);
