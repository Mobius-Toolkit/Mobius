import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { IssueStarts } from "../IssueStarts.ts";
import { Api } from "./Api.ts";

export const IssueStartsHandlers = HttpApiBuilder.group(
  Api,
  "issueStarts",
  Effect.fn(function* (handlers) {
    const starts = yield* IssueStarts;

    return handlers
      .handle("requestStart", ({ payload }) =>
        starts.requestStart(payload.repository, payload.number, payload.by).pipe(
          Effect.catchTags({ GitHubError: Effect.die, UnknownRepository: Effect.die }),
          Effect.map((started) => ({ started })),
        ),
      )
      .handle("clearStart", ({ payload }) =>
        starts.clearStart(payload.repository, payload.number).pipe(Effect.as({})),
      )
      .handle("upgradeReadyStarts", ({ payload }) =>
        starts
          .upgradeReadyStarts(payload.repository, payload.copied)
          .pipe(
            Effect.catchTags({ GitHubError: Effect.die, UnknownRepository: Effect.die }),
            Effect.as({}),
          ),
      );
  }),
);
