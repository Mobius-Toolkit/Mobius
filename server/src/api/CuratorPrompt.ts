import { Schema } from "effect";

export class CuratorPromptFailed extends Schema.TaggedError<CuratorPromptFailed>()(
  "CuratorPromptFailed",
  { error: Schema.String },
) {}

// maintenance is the maintenance Workstream of the organization. Its number is 0 when the organization has none.
// skillRepository tells that the repository is the skill repository of the organization. skillsPrompt and retryPrefix
// are texts of Go.
export const CuratorPromptRequest = Schema.Struct({
  session: Schema.Int,
  organization: Schema.String,
  repository: Schema.String,
  skillRepository: Schema.Boolean,
  skillsPrompt: Schema.String,
  retryPrefix: Schema.String,
  maintenance: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
  requests: Schema.Array(Schema.String),
});

// Each field is a prompt section, or an empty text.
export const CuratorPromptAnswer = Schema.Struct({
  maintenance: Schema.String,
  requests: Schema.String,
  skills: Schema.String,
  versions: Schema.String,
  problems: Schema.String,
  leads: Schema.String,
});
