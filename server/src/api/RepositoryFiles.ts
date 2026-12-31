import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { errorBody } from "./Wire.ts";

export class RepositoryFilesFailed extends Schema.TaggedError<RepositoryFilesFailed>()(
  "RepositoryFilesFailed",
  { error: Schema.String },
) {}
export const RepositoryFilesFailedBody = errorBody(
  "RepositoryFilesFailed",
  RepositoryFilesFailed,
  502,
);

export const FetchRequest = Schema.Struct({
  repository: Schema.String,
  cloneUrl: Schema.optional(Schema.String),
  token: Schema.optional(Schema.String),
});

// fetchTimeoutMillis is the time that the fetch can take before the sections come from the last fetch, or 0 for no
// limit. Only the Lead gets that fallback.
export const SectionsRequest = Schema.Struct({
  repository: Schema.String,
  role: Schema.String,
  defaultBranch: Schema.String,
  cloneUrl: Schema.optional(Schema.String),
  token: Schema.optional(Schema.String),
  fetchError: Schema.optional(Schema.String),
  fetchTimeoutMillis: Schema.Int,
});

// fetched is false when the fetch failed and the sections come from the last fetch.
export const SectionsAnswer = Schema.Struct({ text: Schema.String, fetched: Schema.Boolean });

export class RepositoryFilesApiGroup extends HttpApiGroup.make("repositoryFiles")
  .add(
    HttpApiEndpoint.post("fetchRepository", "/internal/fetch", {
      payload: FetchRequest,
      success: Schema.Struct({}),
      error: RepositoryFilesFailedBody,
    }),
  )
  .add(
    HttpApiEndpoint.post("repositorySections", "/internal/repository-sections", {
      payload: SectionsRequest,
      success: SectionsAnswer,
      error: RepositoryFilesFailedBody,
    }),
  ) {}
