import { Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { BadRequestBody, QueryErrors } from "./Usage.ts";
import { Envelope, errorBody } from "./Wire.ts";

export class MemoryNotFound extends Schema.TaggedError<MemoryNotFound>()("MemoryNotFound", {
  error: Schema.String,
}) {}
export const MemoryNotFoundBody = errorBody("MemoryNotFound", MemoryNotFound, 404);

export class MemoryConflict extends Schema.TaggedError<MemoryConflict>()("MemoryConflict", {
  error: Schema.String,
}) {}
export const MemoryConflictBody = errorBody("MemoryConflict", MemoryConflict, 409);

export class MemoryTooLong extends Schema.TaggedError<MemoryTooLong>()("MemoryTooLong", {
  error: Schema.String,
}) {}
export const MemoryTooLongBody = errorBody("MemoryTooLong", MemoryTooLong, 422);

export const MemoryFileName = Schema.Literals([
  "shared",
  "lead",
  "implementer",
  "reviewer",
  "judge",
  "researcher",
  "diagnoser",
  "curator",
]);

export const MemoryAuthor = Schema.Literals(["curator", "owner"]);

export const MemoryFile = Schema.Struct({
  file: MemoryFileName,
  lines: Schema.Int,
});

export const MemoryVersion = Schema.Struct({
  id: Schema.Int,
  time: Schema.String,
  author: MemoryAuthor,
  reason: Schema.String,
  text: Schema.String,
  before: Schema.String,
  revertible: Schema.Boolean,
  revert_problem: Schema.String,
});

export const MemoryVersionsPage = Schema.Struct({
  versions: Schema.Array(MemoryVersion),
  older: Schema.Boolean,
});

export const SaveMemoryBody = Schema.Struct({
  text: Schema.String,
  base_version: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
});

const RecordBody = Schema.Struct({ record: Schema.String });

const RepoPath = {
  owner: Schema.String,
  name: Schema.String,
};

const FilePath = {
  ...RepoPath,
  file: Schema.String,
};

const VersionPath = {
  ...FilePath,
  id: Schema.NumberFromString.pipe(Schema.decodeTo(Schema.Int)),
};

export class MemoryApiGroup extends HttpApiGroup.make("memory")
  .add(
    HttpApiEndpoint.get("listMemoryFiles", "/api/repositories/:owner/:name/memory", {
      params: RepoPath,
      success: Envelope(Schema.Array(MemoryFile)),
      error: [BadRequestBody, MemoryNotFoundBody, DatabaseError],
    }),
    HttpApiEndpoint.get("listMemoryVersions", "/api/repositories/:owner/:name/memory/:file", {
      params: FilePath,
      query: {
        before: Schema.optional(Schema.NumberFromString.pipe(Schema.decodeTo(Schema.Int))),
      },
      success: Envelope(MemoryVersionsPage),
      error: [BadRequestBody, MemoryNotFoundBody, DatabaseError],
    }),
    HttpApiEndpoint.put("saveMemory", "/api/repositories/:owner/:name/memory/:file", {
      params: FilePath,
      payload: SaveMemoryBody,
      success: RecordBody,
      error: [
        BadRequestBody,
        MemoryNotFoundBody,
        MemoryConflictBody,
        MemoryTooLongBody,
        DatabaseError,
      ],
    }),
    HttpApiEndpoint.post("revertMemory", "/api/repositories/:owner/:name/memory/:file/:id/revert", {
      params: VersionPath,
      success: RecordBody,
      error: [BadRequestBody, MemoryNotFoundBody, MemoryConflictBody, DatabaseError],
    }),
  )
  .middleware(QueryErrors) {}

// Temporary routes for the Go Curator and Changelog until their tasks move to Bun.
export const SaveInternalMemoryRequest = Schema.Struct({
  repository: Schema.String,
  file: Schema.String,
  author: Schema.String,
  reason: Schema.String,
  text: Schema.String,
});

export const EditInternalMemoryRequest = Schema.Struct({
  repository: Schema.String,
  file: Schema.String,
  old: Schema.String,
  new: Schema.String,
  reason: Schema.String,
});

export const EditInternalMemoryResponse = Schema.Struct({
  text: Schema.String,
  refused: Schema.String,
});

export const MemorySizesRequest = Schema.Struct({
  repository: Schema.String,
});

export const MemorySizesResponse = Schema.Struct({
  section: Schema.String,
});

export const NewestMemoryResponse = Schema.Struct({
  id: Schema.Int,
});

export const MemoryPathsRequest = Schema.Struct({
  repositories: Schema.Array(Schema.String),
});

export const MemoryPathsResponse = Schema.Struct({
  paths: Schema.Array(Schema.String),
});

const done = Schema.Struct({});

export class MemoryControlApiGroup extends HttpApiGroup.make("memoryControl").add(
  HttpApiEndpoint.post("saveInternalMemory", "/internal/memory/save", {
    payload: SaveInternalMemoryRequest,
    success: done,
    error: [MemoryTooLongBody, DatabaseError],
  }),
  HttpApiEndpoint.post("editInternalMemory", "/internal/memory/edit", {
    payload: EditInternalMemoryRequest,
    success: EditInternalMemoryResponse,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("memorySizes", "/internal/memory/sizes", {
    payload: MemorySizesRequest,
    success: MemorySizesResponse,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("newestMemory", "/internal/memory/newest", {
    payload: MemorySizesRequest,
    success: NewestMemoryResponse,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("memoryPaths", "/internal/memory/paths", {
    payload: MemoryPathsRequest,
    success: MemoryPathsResponse,
    error: DatabaseError,
  }),
) {}
