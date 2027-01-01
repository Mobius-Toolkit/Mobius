import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Curators } from "../Curators.ts";
import { Api } from "./Api.ts";

export const CuratorsHandlers = HttpApiBuilder.group(
  Api,
  "curators",
  Effect.fn(function* (handlers) {
    const curators = yield* Curators;

    return handlers
      .handle("startCurator", ({ payload }) => curators.start(payload.repository))
      .handle("startCuratorForRequests", ({ payload }) =>
        curators.startForRequests(payload.repository).pipe(Effect.as({})),
      )
      .handle("startCuratorAfterEnds", ({ payload }) =>
        curators.startAfterEnds(payload.repository).pipe(Effect.as({})),
      )
      .handle("tellCurator", ({ payload }) => curators.tell(payload.repository, payload.text))
      .handle("editCuratorMemory", ({ payload }) => curators.editMemory(payload))
      .handle("createCuratorIssue", ({ payload }) => curators.createIssue(payload))
      .handle("reportCuratorGap", ({ payload }) => curators.reportGap(payload));
  }),
);
