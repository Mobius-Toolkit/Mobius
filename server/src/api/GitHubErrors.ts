import { Schema } from "effect";

export class GitHubError extends Schema.TaggedError<GitHubError>()(
  "GitHubError",
  { cause: Schema.Defect() },
  { httpApiStatus: 502 },
) {}

export class UnknownRepository extends Schema.TaggedError<UnknownRepository>()(
  "UnknownRepository",
  { fullName: Schema.String },
  { httpApiStatus: 404 },
) {}
