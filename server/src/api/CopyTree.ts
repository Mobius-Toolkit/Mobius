import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";

export class CopyTreeApiGroup extends HttpApiGroup.make("copyTree").add(
  HttpApiEndpoint.post("sync", "/internal/copy-tree/sync", {
    payload: Schema.Struct({
      repository: Schema.String,
    }),
    success: Schema.Struct({ changed: Schema.Boolean }),
    error: [DatabaseError, GitHubError, UnknownRepository],
  }),
) {}
