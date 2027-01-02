import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { FailureRecords } from "../FailureRecords.ts";
import { Api } from "./Api.ts";

export const FailureRecordsHandlers = HttpApiBuilder.group(
  Api,
  "failureRecords",
  Effect.fn(function* (handlers) {
    const records = yield* FailureRecords;

    return handlers
      .handle("recordCheckTimeout", ({ payload }) =>
        records.recordCheckTimeout(payload).pipe(Effect.as({})),
      )
      .handle("recordInitFailure", ({ payload }) =>
        records.recordInitFailure(payload).pipe(Effect.as({})),
      )
      .handle("checkTimeoutIssue", ({ payload }) =>
        records
          .checkTimeoutIssue(payload.repository)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("initFailureIssue", ({ payload }) =>
        records
          .initFailureIssue(payload.repository, payload.timeLimit)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("ciFailureIssues", ({ payload }) =>
        records
          .ciFailureIssues(payload.repository)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("endCiFailures", ({ payload }) => records.endCiFailures(payload));
  }),
);
