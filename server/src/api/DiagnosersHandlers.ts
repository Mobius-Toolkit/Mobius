import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Diagnosers } from "../Diagnosers.ts";
import { Api } from "./Api.ts";

export const DiagnosersHandlers = HttpApiBuilder.group(
  Api,
  "diagnosers",
  Effect.fn(function* (handlers) {
    const diagnosers = yield* Diagnosers;

    return handlers
      .handle("startDiagnoser", ({ payload }) => diagnosers.start(payload).pipe(Effect.as({})))
      .handle("pullRequestDiagnosis", ({ payload }) => diagnosers.pullRequestDiagnosis(payload))
      .handle("endedDiagnosis", ({ payload }) =>
        diagnosers
          .endedDiagnosis(payload)
          .pipe(Effect.map((section) => ({ section, waits: false }))),
      )
      .handle("reportFailure", ({ payload }) =>
        diagnosers.reportFailure(payload.session, payload.failure),
      );
  }),
);
