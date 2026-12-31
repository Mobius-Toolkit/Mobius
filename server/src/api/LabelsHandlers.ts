import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Labels } from "../Labels.ts";
import { Api } from "./Api.ts";

export const LabelsHandlers = HttpApiBuilder.group(
  Api,
  "labels",
  Effect.fn(function* (handlers) {
    const labels = yield* Labels;

    return handlers
      .handle("list", () => Effect.succeed({ labels: labels.list() }))
      .handle("check", ({ payload }) =>
        labels.check(payload.repository).pipe(Effect.map((checks) => ({ checks }))),
      )
      .handle("fix", ({ payload }) => labels.fix(payload.repository).pipe(Effect.as({})));
  }),
);
