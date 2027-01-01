import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { errorBody } from "./Wire.ts";

export class SkillsFailed extends Schema.TaggedError<SkillsFailed>()("SkillsFailed", {
  error: Schema.String,
}) {}
export const SkillsFailedBody = errorBody("SkillsFailed", SkillsFailed, 502);

export const SkillFile = Schema.Struct({ path: Schema.String, content: Schema.String });

export const SkillProposal = Schema.Struct({
  name: Schema.String,
  reason: Schema.String,
  repository: Schema.String,
  files: Schema.Array(SkillFile),
});

// repeated tells that a background session already sent this proposal.
export const ProposeSkillRequest = Schema.Struct({
  session: Schema.Int,
  role: Schema.String,
  organization: Schema.String,
  repository: Schema.String,
  issue: Schema.Int,
  repeated: Schema.Boolean,
  proposal: SkillProposal,
});

export const RejectSkillRequest = Schema.Struct({
  lead: Schema.Boolean,
  organization: Schema.String,
  repository: Schema.String,
  workstream: Schema.Int,
  name: Schema.String,
  reason: Schema.String,
});

// text is the answer of the tool. refused is the refusal text, or an empty text.
export const SkillToolAnswer = Schema.Struct({ text: Schema.String, refused: Schema.String });

export const RejectionsRequest = Schema.Struct({ organization: Schema.String });
export const RejectionsAnswer = Schema.Struct({ section: Schema.String });

export const ChangelogRequest = Schema.Struct({ release: Schema.String });

// unrecorded are the Harnesses for which Mobius records no skill use. now is the time of the engine.
export const SkillReviewRequest = Schema.Struct({
  repositories: Schema.Array(Schema.String),
  now: Schema.String,
  unrecorded: Schema.Array(Schema.String),
});

const errors = [SkillsFailedBody, DatabaseError];

export class SkillsApiGroup extends HttpApiGroup.make("skills").add(
  HttpApiEndpoint.post("sendChangelog", "/internal/changelog/send", {
    payload: ChangelogRequest,
    success: Schema.Struct({}),
  }),
  HttpApiEndpoint.post("proposeSkill", "/internal/skills/propose", {
    payload: ProposeSkillRequest,
    success: SkillToolAnswer,
    error: errors,
  }),
  HttpApiEndpoint.post("rejectSkillProposal", "/internal/skills/reject", {
    payload: RejectSkillRequest,
    success: SkillToolAnswer,
    error: errors,
  }),
  HttpApiEndpoint.post("skillRejections", "/internal/skills/rejections", {
    payload: RejectionsRequest,
    success: RejectionsAnswer,
    error: errors,
  }),
  HttpApiEndpoint.post("reviewSkills", "/internal/skills/review", {
    payload: SkillReviewRequest,
    success: Schema.Struct({}),
  }),
) {}
