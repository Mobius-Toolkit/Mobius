import { DateTime, Effect, Option } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { IssueTriage } from "../IssueTriage.ts";
import { Api } from "./Api.ts";

export const IssueTriageHandlers = HttpApiBuilder.group(
  Api,
  "issueTriage",
  Effect.fn(function* (handlers) {
    const triage = yield* IssueTriage;

    return handlers
      .handle("setTriage", ({ payload }) =>
        triage
          .setTriage(
            payload.repository,
            payload.number,
            payload.triage,
            Option.fromNullishOr(payload.at).pipe(Option.map(DateTime.makeUnsafe)),
          )
          .pipe(
            Effect.catchTag("GoSocketError", Effect.die),
            Effect.map((changed) => ({ changed })),
          ),
      )
      .handle("addTriageRows", ({ payload }) =>
        triage.addTriageRows(payload.repository).pipe(Effect.as({})),
      )
      .handle("hasTriageState", ({ payload }) =>
        triage
          .hasTriageState(payload.repository, payload.number, payload.labeled)
          .pipe(Effect.map((found) => ({ triage: found }))),
      );
  }),
);
