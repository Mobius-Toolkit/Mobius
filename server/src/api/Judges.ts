import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { ResearcherSettings } from "./Researchers.ts";

// from is the state of the task before the Judge. head is the head commit of the pull request, and the worktree of the
// session is detached there.
export const RunJudge = Schema.Struct({
  task: Schema.Int,
  repository: Schema.String,
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
  issue: Schema.Int,
  head: Schema.String,
  from: Schema.String,
  settings: ResearcherSettings,
});

// session is the row of the session, or 0 when no session was added. error is the reason of the outcome failed.
export const JudgeRun = Schema.Struct({
  outcome: Schema.Literals(["done", "moved", "hung", "stopped", "failed"]),
  session: Schema.Int,
  error: Schema.String,
});

export const StopJudge = Schema.Struct({ task: Schema.Int });

// newest is the time of the newest item of the task, or null to forget the task. period is in milliseconds.
export const JudgeQuiet = Schema.Struct({
  task: Schema.Int,
  newest: Schema.NullOr(Schema.String),
  period: Schema.Int,
});

// The session of the Judge of a pull request, and the quiet period of the items that wait for a Judge.
export class JudgesApiGroup extends HttpApiGroup.make("judges")
  .add(
    HttpApiEndpoint.post("runJudge", "/internal/judges/run", {
      payload: RunJudge,
      success: JudgeRun,
    }),
  )
  .add(
    HttpApiEndpoint.post("stopJudge", "/internal/judges/stop", {
      payload: StopJudge,
      success: Schema.Struct({ stopped: Schema.Boolean }),
    }),
  )
  .add(
    HttpApiEndpoint.post("judgeQuiet", "/internal/judges/quiet", {
      payload: JudgeQuiet,
      success: Schema.Struct({ ended: Schema.Boolean }),
    }),
  ) {}
