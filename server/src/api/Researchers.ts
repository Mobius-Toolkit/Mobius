import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { SessionFailed, TurnLimits, TurnTexts } from "./Sessions.ts";

// The agent that starts the Researcher: its Role, its Workstream and its session row. issue is null for none.
export const ResearcherCaller = Schema.Struct({
  role: Schema.String,
  organization: Schema.String,
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
  issue: Schema.NullOr(Schema.Int),
  parent: Schema.Int,
});

// The limits and the texts that the Go host owns. The times are in milliseconds. detailsPrefix starts the prompt that
// gives new details to the Researcher. wait.prompt is the prompt of the wait for the background tasks.
export const ResearcherSettings = Schema.Struct({
  dataDir: Schema.String,
  agentsAddr: Schema.String,
  toolsTimeout: Schema.Int,
  startTimeout: Schema.Int,
  maxRestarts: Schema.Int,
  limits: TurnLimits,
  texts: TurnTexts,
  detailsPrefix: Schema.String,
  wait: Schema.Struct({
    prompt: Schema.String,
    interval: Schema.Int,
    timeout: Schema.Int,
    note: Schema.String,
  }),
});

export const StartResearcher = Schema.Struct({
  caller: ResearcherCaller,
  repository: Schema.String,
  question: Schema.String,
  settings: ResearcherSettings,
});

// refused tells that the drain is sealed, so no session was added.
export const StartedResearcher = Schema.Struct({ refused: Schema.Boolean, id: Schema.Int });

const Workstream = Schema.Struct({
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
});

export const ResearcherId = Schema.Struct({ ...Workstream.fields, id: Schema.Int });

export const ResearcherMessage = Schema.Struct({ ...ResearcherId.fields, text: Schema.String });

const errors = [SessionFailed, DatabaseError];

// A Researcher is open from its start until it gives its report or stops. found tells that such a Researcher of the
// Workstream was open.
export class ResearchersApiGroup extends HttpApiGroup.make("researchers")
  .add(
    HttpApiEndpoint.post("startResearcher", "/internal/researchers/start", {
      payload: StartResearcher,
      success: StartedResearcher,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("stopResearcher", "/internal/researchers/stop", {
      payload: ResearcherId,
      success: Schema.Struct({ found: Schema.Boolean }),
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("stopWorkstreamResearchers", "/internal/researchers/stop-workstream", {
      payload: Workstream,
      success: Schema.Struct({}),
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("messageResearcher", "/internal/researchers/message", {
      payload: ResearcherMessage,
      success: Schema.Struct({ found: Schema.Boolean }),
      error: errors,
    }),
  ) {}
