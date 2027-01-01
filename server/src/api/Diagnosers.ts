import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { ResearcherSettings } from "./Researchers.ts";
import { errorBody } from "./Wire.ts";

export class DiagnoserFailed extends Schema.TaggedError<DiagnoserFailed>()("DiagnoserFailed", {
  error: Schema.String,
}) {}
const DiagnoserFailedBody = errorBody("DiagnoserFailed", DiagnoserFailed, 502);

// The limits and the texts that the Go host owns, as for a Researcher. prompt is the text that starts the prompt of the
// Diagnoser.
export const DiagnoserSettings = Schema.Struct({
  ...ResearcherSettings.fields,
  prompt: Schema.String,
});

export const StartDiagnoser = Schema.Struct({
  repository: Schema.String,
  settings: DiagnoserSettings,
});

const Head = {
  repository: Schema.String,
  defaultBranch: Schema.String,
  pullRequest: Schema.Int,
  head: Schema.String,
};

export const PullRequestDiagnosisRequest = Schema.Struct({
  ...Head,
  settings: DiagnoserSettings,
});

export const EndedDiagnosisRequest = Schema.Struct(Head);

// section is the text for the items of a fix round, or an empty text. waits tells that the Diagnoser of the head has not
// ended.
export const Diagnosis = Schema.Struct({ section: Schema.String, waits: Schema.Boolean });

export const ReportedFailure = Schema.Struct({
  reason: Schema.String,
  test: Schema.String,
  location: Schema.String,
  lines: Schema.String,
  caused_by_pull_request: Schema.Boolean,
  same_record: Schema.Int,
});

export const ReportFailure = Schema.Struct({ session: Schema.Int, failure: ReportedFailure });

// text is the answer of the tool. refused is the refusal text, or an empty text.
export const FailureAnswer = Schema.Struct({ text: Schema.String, refused: Schema.String });

const errors = [DiagnoserFailedBody, DatabaseError];

export class DiagnosersApiGroup extends HttpApiGroup.make("diagnosers")
  .add(
    HttpApiEndpoint.post("startDiagnoser", "/internal/diagnosers/start", {
      payload: StartDiagnoser,
      success: Schema.Struct({}),
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("pullRequestDiagnosis", "/internal/diagnosers/pull-request-diagnosis", {
      payload: PullRequestDiagnosisRequest,
      success: Diagnosis,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("endedDiagnosis", "/internal/diagnosers/ended-diagnosis", {
      payload: EndedDiagnosisRequest,
      success: Diagnosis,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("reportFailure", "/internal/diagnosers/report-failure", {
      payload: ReportFailure,
      success: FailureAnswer,
      error: errors,
    }),
  ) {}
