import { Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { AccessApiGroup } from "./Access.ts";
import { AgentsApiGroup } from "./Agents.ts";
import { ChecksApiGroup, StartCheckApiGroup } from "./Checks.ts";
import { DatabaseError } from "./DatabaseError.ts";
import { DevicesApiGroup } from "./Devices.ts";
import { HarnessesApiGroup, HarnessReadsApiGroup } from "./Harnesses.ts";
import { IssueBindingsApiGroup, IssueSettingsApiGroup } from "./IssueSettings.ts";
import { KeptApiGroup } from "./Kept.ts";
import { RoleReadsApiGroup, RolesApiGroup } from "./Roles.ts";
import { McpHostApiGroup } from "./McpHost.ts";
import { McpServersApiGroup } from "./McpServers.ts";
import { MemoryApiGroup } from "./Memory.ts";
import { PauseControlApiGroup, PausesApiGroup } from "./Pauses.ts";
import { DiagnosersApiGroup } from "./Diagnosers.ts";
import { OperatorsApiGroup } from "./Operators.ts";
import { ResearchersApiGroup } from "./Researchers.ts";
import { JudgesApiGroup } from "./Judges.ts";
import { ReviewersApiGroup } from "./Reviewers.ts";
import { TriagersApiGroup } from "./Triagers.ts";
import { CuratorsApiGroup } from "./Curators.ts";
import { RepositoryFilesApiGroup } from "./RepositoryFiles.ts";
import { SessionEndApiGroup } from "./SessionEnd.ts";
import { SessionLimitsApiGroup } from "./SessionLimits.ts";
import { SessionOpenApiGroup } from "./SessionOpen.ts";
import { SessionRepliesApiGroup } from "./SessionReplies.ts";
import { SessionsApiGroup } from "./Sessions.ts";
import { SkillsApiGroup } from "./Skills.ts";
import { SkillUsageApiGroup } from "./SkillUsage.ts";
import { SlotsApiGroup } from "./Slots.ts";
import { DrainApiGroup } from "./Drain.ts";
import { StepsApiGroup } from "./Steps.ts";
import { TranscriptRowsApiGroup } from "./TranscriptRows.ts";
import { TurnUsageApiGroup } from "./TurnUsage.ts";
import { IssueStartsApiGroup } from "./IssueStarts.ts";
import { DeploymentTodosApiGroup } from "./DeploymentTodos.ts";
import { IssueCreateApiGroup } from "./IssueCreate.ts";
import { WorkstreamCreateApiGroup } from "./WorkstreamCreate.ts";
import { WorkstreamsApiGroup } from "./Workstreams.ts";
import { WorkstreamCloseApiGroup } from "./WorkstreamClose.ts";
import { WorkstreamRoutesApiGroup } from "./WorkstreamRoutes.ts";
import { CopyStateApiGroup } from "./CopyState.ts";
import { IncomingEventsApiGroup } from "./IncomingEvents.ts";
import { IncomingChangesApiGroup } from "./IncomingChanges.ts";
import { IncomingTreeChangesApiGroup } from "./IncomingTreeChanges.ts";
import { TreeCheckApiGroup } from "./TreeCheck.ts";
import { CopyTreeApiGroup } from "./CopyTree.ts";
import { FailureRecordsApiGroup } from "./FailureRecords.ts";
import { CiBreaksApiGroup, CiStopsApiGroup } from "./CiBreaks.ts";
import { RecordIssuesApiGroup } from "./RecordIssues.ts";
import { IssueTriageApiGroup } from "./IssueTriage.ts";
import { InboxApiGroup, InboxItemsApiGroup } from "./Inbox.ts";
import { LabelsApiGroup } from "./Labels.ts";
import { CommentsApiGroup } from "./Comments.ts";
import { BlockerCyclesApiGroup } from "./BlockerCycles.ts";
import { BucketsApiGroup } from "./Buckets.ts";
import { ApprovalCommitsApiGroup } from "./ApprovalCommits.ts";
import { OutgoingChangesApiGroup } from "./OutgoingChanges.ts";
import { TrustApiGroup } from "./Trust.ts";
import { NoticesApiGroup } from "./Notices.ts";
import { SwitchControlApiGroup, SwitchesApiGroup } from "./Switches.ts";
import { UsageApiGroup } from "./Usage.ts";
import { VoiceApiGroup } from "./Voice.ts";

export const HealthResponse = Schema.Struct({
  data: Schema.Struct({ ok: Schema.Literal(true), release: Schema.String }),
});

export class InternalApiGroup extends HttpApiGroup.make("internal").add(
  HttpApiEndpoint.get("health", "/internal/health", {
    success: HealthResponse,
    error: DatabaseError,
  }),
) {}

export class Api extends HttpApi.make("mobius")
  .add(InternalApiGroup)
  .add(UsageApiGroup)
  .add(DevicesApiGroup)
  .add(VoiceApiGroup)
  .add(AgentsApiGroup)
  .add(McpServersApiGroup)
  .add(MemoryApiGroup)
  .add(SessionsApiGroup)
  .add(SessionOpenApiGroup)
  .add(SessionEndApiGroup)
  .add(ResearchersApiGroup)
  .add(DiagnosersApiGroup)
  .add(TriagersApiGroup)
  .add(JudgesApiGroup)
  .add(ReviewersApiGroup)
  .add(CuratorsApiGroup)
  .add(OperatorsApiGroup)
  .add(SessionLimitsApiGroup)
  .add(SessionRepliesApiGroup)
  .add(McpHostApiGroup)
  .add(SlotsApiGroup)
  .add(PausesApiGroup)
  .add(PauseControlApiGroup)
  .add(TurnUsageApiGroup)
  .add(StepsApiGroup)
  .add(ChecksApiGroup)
  .add(StartCheckApiGroup)
  .add(RepositoryFilesApiGroup)
  .add(DrainApiGroup)
  .add(TranscriptRowsApiGroup)
  .add(KeptApiGroup)
  .add(HarnessesApiGroup)
  .add(HarnessReadsApiGroup)
  .add(SkillUsageApiGroup)
  .add(IssueSettingsApiGroup)
  .add(IssueBindingsApiGroup)
  .add(RolesApiGroup)
  .add(RoleReadsApiGroup)
  .add(AccessApiGroup)
  .add(SwitchesApiGroup)
  .add(SwitchControlApiGroup)
  .add(InboxApiGroup)
  .add(InboxItemsApiGroup)
  .add(NoticesApiGroup)
  .add(DeploymentTodosApiGroup)
  .add(IssueStartsApiGroup)
  .add(IssueTriageApiGroup)
  .add(CopyStateApiGroup)
  .add(IncomingEventsApiGroup)
  .add(IncomingChangesApiGroup)
  .add(IncomingTreeChangesApiGroup)
  .add(TreeCheckApiGroup)
  .add(CopyTreeApiGroup)
  .add(FailureRecordsApiGroup)
  .add(CiBreaksApiGroup)
  .add(CiStopsApiGroup)
  .add(RecordIssuesApiGroup)
  .add(IssueCreateApiGroup)
  .add(WorkstreamCreateApiGroup)
  .add(WorkstreamsApiGroup)
  .add(WorkstreamCloseApiGroup)
  .add(WorkstreamRoutesApiGroup)
  .add(LabelsApiGroup)
  .add(CommentsApiGroup)
  .add(TrustApiGroup)
  .add(BlockerCyclesApiGroup)
  .add(BucketsApiGroup)
  .add(ApprovalCommitsApiGroup)
  .add(OutgoingChangesApiGroup)
  .add(SkillsApiGroup) {}
