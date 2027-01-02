import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";

// now is the time of the engine clock in the format RFC 3339 with nanoseconds.
export const ReadCiBreaks = Schema.Struct({ repository: Schema.String, now: Schema.String });

// skipped is true when GitHub refused the list of runs with a 4xx status.
export const ReadCiBreaksResult = Schema.Struct({ skipped: Schema.Boolean });

export const CiBreakRepository = Schema.Struct({ repository: Schema.String });

export class CiBreaksApiGroup extends HttpApiGroup.make("ciBreaks").add(
  HttpApiEndpoint.post("readCiBreaks", "/internal/ci-breaks/read", {
    payload: ReadCiBreaks,
    success: ReadCiBreaksResult,
    error: [GitHubError, UnknownRepository, DatabaseError],
  }),
  HttpApiEndpoint.post("createCiBreakIssues", "/internal/ci-breaks/create-issues", {
    payload: CiBreakRepository,
    success: Schema.Struct({}),
    error: [GitHubError, UnknownRepository, DatabaseError],
  }),
  HttpApiEndpoint.post("startCiBreakTasks", "/internal/ci-breaks/start-tasks", {
    payload: CiBreakRepository,
    success: Schema.Struct({}),
    error: [GitHubError, UnknownRepository, DatabaseError],
  }),
) {}
