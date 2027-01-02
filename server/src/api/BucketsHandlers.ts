import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Buckets } from "../Buckets.ts";
import { Api } from "./Api.ts";

export const BucketsHandlers = HttpApiBuilder.group(
  Api,
  "buckets",
  Effect.fn(function* (handlers) {
    const buckets = yield* Buckets;

    return handlers.handle("fill", ({ payload }) =>
      buckets.fill(payload.repository).pipe(
        Effect.catch((error) =>
          Effect.logWarning("fill the buckets").pipe(
            Effect.annotateLogs({ repository: payload.repository, error: String(error) }),
          ),
        ),
        Effect.as({}),
      ),
    );
  }),
);
