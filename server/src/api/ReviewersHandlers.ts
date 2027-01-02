import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Reviewers } from "../Reviewers.ts";
import { Api } from "./Api.ts";

export const ReviewersHandlers = HttpApiBuilder.group(
  Api,
  "reviewers",
  Effect.fn(function* (handlers) {
    const reviewers = yield* Reviewers;

    return handlers
      .handle("runReviewer", ({ payload }) => reviewers.run(payload))
      .handle("stopReviewer", ({ payload }) =>
        reviewers.stop(payload.task).pipe(Effect.map((stopped) => ({ stopped }))),
      );
  }),
);
