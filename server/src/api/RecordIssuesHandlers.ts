import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { RecordIssues } from "../RecordIssues.ts";
import { Api } from "./Api.ts";

export const RecordIssuesHandlers = HttpApiBuilder.group(
  Api,
  "recordIssues",
  Effect.fn(function* (handlers) {
    const records = yield* RecordIssues;

    return handlers
      .handle("maintenance", ({ payload }) =>
        records
          .maintenance(payload.organization)
          .pipe(Effect.catchTag("GoSocketError", Effect.die)),
      )
      .handle("createRecordIssue", ({ payload }) =>
        records.create(payload).pipe(
          Effect.catchTag("GoSocketError", Effect.die),
          Effect.map((status) => ({ status })),
        ),
      );
  }),
);
