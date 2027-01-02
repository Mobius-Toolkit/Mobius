import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { ResearcherSettings } from "./Researchers.ts";

// head is the head commit of the pull request, and the worktree of the session is detached there. defaultBranch gives
// the base of the diff. needs has the prompt that asks for the deployment needs, and the prompt of its wait for the
// background tasks. parent is the session of the Implementer that pushed the head.
export const RunReviewer = Schema.Struct({
  task: Schema.Int,
  repository: Schema.String,
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
  issue: Schema.Int,
  pullRequest: Schema.Int,
  parent: Schema.NullOr(Schema.Int),
  head: Schema.String,
  defaultBranch: Schema.String,
  needs: Schema.Struct({ prompt: Schema.String, waitPrompt: Schema.String }),
  settings: ResearcherSettings,
});

// session is the row of the session, or 0 when no session was added. error is the reason of the outcome failed. The
// outcome left tells that the session left the queue before it got a slot.
export const ReviewerRun = Schema.Struct({
  outcome: Schema.Literals(["done", "moved", "hung", "stopped", "failed", "left"]),
  session: Schema.Int,
  error: Schema.String,
});

export const StopReviewer = Schema.Struct({ task: Schema.Int });

// The session of the Reviewer of a pull request.
export class ReviewersApiGroup extends HttpApiGroup.make("reviewers")
  .add(
    HttpApiEndpoint.post("runReviewer", "/internal/reviewers/run", {
      payload: RunReviewer,
      success: ReviewerRun,
    }),
  )
  .add(
    HttpApiEndpoint.post("stopReviewer", "/internal/reviewers/stop", {
      payload: StopReviewer,
      success: Schema.Struct({ stopped: Schema.Boolean }),
    }),
  ) {}
