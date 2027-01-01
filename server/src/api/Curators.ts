import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { ResearcherSettings } from "./Researchers.ts";
import { SessionFailed } from "./Sessions.ts";

// The limits and the texts that the Go host owns. prompt and skillsPrompt are the prompt texts of the Curator.
// retryPrefix is the first line of each retry prompt.
export const CuratorSettings = Schema.Struct({
  ...ResearcherSettings.fields,
  prompt: Schema.String,
  skillsPrompt: Schema.String,
  retryPrefix: Schema.String,
});

export const CuratorRepository = Schema.Struct({ repository: Schema.String });

// refused tells that the drain is sealed, so no session was added.
export const StartedCurator = Schema.Struct({ refused: Schema.Boolean });

export const TellCurator = Schema.Struct({ repository: Schema.String, text: Schema.String });

export const EditCuratorMemory = Schema.Struct({
  session: Schema.Int,
  repository: Schema.String,
  file: Schema.String,
  old: Schema.String,
  new: Schema.String,
  reason: Schema.String,
});

export const ReportCuratorGap = Schema.Struct({
  session: Schema.Int,
  repository: Schema.String,
  text: Schema.String,
});

export const CreateCuratorIssue = Schema.Struct({
  session: Schema.Int,
  repository: Schema.String,
  maintenanceRepository: Schema.String,
  maintenanceNumber: Schema.Int,
  title: Schema.String,
  body: Schema.String,
  blockedBy: Schema.Array(Schema.Int),
});

// refused is "" when the tool did its work, else the refusal text for the agent.
export const CuratorToolResult = Schema.Struct({ text: Schema.String, refused: Schema.String });

// A Curator runs for one repository at a time. A start while a Curator of the repository runs makes one more Curator wait
// for the end of the running one. The table curator_requests keeps the requests of the Owner until the Coordinator chat
// gets the result.
export class CuratorsApiGroup extends HttpApiGroup.make("curators")
  .add(
    HttpApiEndpoint.post("startCurator", "/internal/curators/start", {
      payload: CuratorRepository,
      success: StartedCurator,
      error: [SessionFailed, DatabaseError],
    }),
  )
  .add(
    HttpApiEndpoint.post("startCuratorForRequests", "/internal/curators/start-waiting", {
      payload: CuratorRepository,
      success: Schema.Struct({}),
      error: [SessionFailed, DatabaseError],
    }),
  )
  .add(
    HttpApiEndpoint.post("startCuratorAfterEnds", "/internal/curators/start-after-ends", {
      payload: CuratorRepository,
      success: Schema.Struct({}),
      error: [SessionFailed, DatabaseError],
    }),
  )
  .add(
    HttpApiEndpoint.post("tellCurator", "/internal/curators/tell", {
      payload: TellCurator,
      success: StartedCurator,
      error: [SessionFailed, DatabaseError],
    }),
  )
  .add(
    HttpApiEndpoint.post("editCuratorMemory", "/internal/curators/edit-memory", {
      payload: EditCuratorMemory,
      success: CuratorToolResult,
      error: DatabaseError,
    }),
  )
  .add(
    HttpApiEndpoint.post("createCuratorIssue", "/internal/curators/create-issue", {
      payload: CreateCuratorIssue,
      success: CuratorToolResult,
      error: [SessionFailed, DatabaseError],
    }),
  )
  .add(
    HttpApiEndpoint.post("reportCuratorGap", "/internal/curators/report-gap", {
      payload: ReportCuratorGap,
      success: CuratorToolResult,
      error: SessionFailed,
    }),
  ) {}
