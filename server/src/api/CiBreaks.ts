import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";
import { Envelope } from "./Wire.ts";

// now is the time of the engine clock in the format RFC 3339 with nanoseconds.
export const ReadCiBreaks = Schema.Struct({ repository: Schema.String, now: Schema.String });

// skipped is true when GitHub refused the list of runs with a 4xx status.
export const ReadCiBreaksResult = Schema.Struct({ skipped: Schema.Boolean });

export const CiBreakRepository = Schema.Struct({ repository: Schema.String });

export const CiStop = Schema.Struct({
  repository: Schema.String,
  branch: Schema.String,
  workflow: Schema.String,
  runUrl: Schema.String,
  issue: Schema.Int,
  issueUrl: Schema.String,
});

export class CiStopsApiGroup extends HttpApiGroup.make("ciStops").add(
  HttpApiEndpoint.get("listCiStops", "/api/ci-stops", {
    success: Envelope(Schema.Array(CiStop)),
    error: DatabaseError,
  }),
) {}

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

  HttpApiEndpoint.post("ciStop", "/internal/ci-breaks/stop", {
    payload: CiBreakRepository,
    success: Schema.Struct({ issues: Schema.Array(Schema.Int) }),
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("ciStopRefusal", "/internal/ci-breaks/stop-refusal", {
    payload: Schema.Struct({ repository: Schema.String, issue: Schema.Int }),
    // refusal is empty when no stop refuses the start.
    success: Schema.Struct({ refusal: Schema.String }),
    error: [UnknownRepository, DatabaseError],
  }),
) {}
