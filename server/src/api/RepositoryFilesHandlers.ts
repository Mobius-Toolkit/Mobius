import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { RepositoryFiles } from "../RepositoryFiles.ts";
import { Api } from "./Api.ts";

export const RepositoryFilesHandlers = HttpApiBuilder.group(
  Api,
  "repositoryFiles",
  Effect.fn(function* (handlers) {
    const files = yield* RepositoryFiles;

    return handlers
      .handle("fetchRepository", ({ payload }) =>
        files.fetch(payload.repository).pipe(Effect.as({})),
      )
      .handle("repositorySections", ({ payload }) => files.sections(payload));
  }),
);
