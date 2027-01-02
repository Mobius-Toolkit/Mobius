import { BunHttpServer } from "@effect/platform-bun";
import { Config, Context, Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { Database } from "./Database.ts";
import { AccessHandlers } from "./api/AccessHandlers.ts";
import { AgentsHandlers } from "./api/AgentsHandlers.ts";
import { Api, HealthResponse } from "./api/Api.ts";
import { ChecksHandlers, StartCheckHandlers } from "./api/ChecksHandlers.ts";
import { DevicesHandlers } from "./api/DevicesHandlers.ts";
import { HarnessesHandlers, HarnessReadsHandlers } from "./api/HarnessesHandlers.ts";
import { IssueBindingsHandlers, IssueSettingsHandlers } from "./api/IssueSettingsHandlers.ts";
import { RolesHandlers, RoleReadsHandlers } from "./api/RolesHandlers.ts";
import { McpHostHandlers } from "./api/McpHostHandlers.ts";
import { McpServersHandlers } from "./api/McpServersHandlers.ts";
import { MemoryHandlers } from "./api/MemoryHandlers.ts";
import { IssueCreateHandlers } from "./api/IssueCreateHandlers.ts";
import { WorkstreamCreateHandlers } from "./api/WorkstreamCreateHandlers.ts";
import { WorkstreamsHandlers } from "./api/WorkstreamsHandlers.ts";
import { WorkstreamCloseHandlers } from "./api/WorkstreamCloseHandlers.ts";
import { WorkstreamRoutesHandlers } from "./api/WorkstreamRoutesHandlers.ts";
import { IssueStartsHandlers } from "./api/IssueStartsHandlers.ts";
import { InboxHandlers, InboxItemsHandlers } from "./api/InboxHandlers.ts";
import { DeploymentTodosHandlers } from "./api/DeploymentTodosHandlers.ts";
import { CopyStateHandlers } from "./api/CopyStateHandlers.ts";
import { IncomingEventsHandlers } from "./api/IncomingEventsHandlers.ts";
import { IncomingChangesHandlers } from "./api/IncomingChangesHandlers.ts";
import { IncomingTreeChangesHandlers } from "./api/IncomingTreeChangesHandlers.ts";
import { TreeCheckHandlers } from "./api/TreeCheckHandlers.ts";
import { CopyTreeHandlers } from "./api/CopyTreeHandlers.ts";
import { FailureRecordsHandlers } from "./api/FailureRecordsHandlers.ts";
import { CiBreaksHandlers, CiStopsHandlers } from "./api/CiBreaksHandlers.ts";
import { RecordIssuesHandlers } from "./api/RecordIssuesHandlers.ts";
import { IssueTriageHandlers } from "./api/IssueTriageHandlers.ts";
import { LabelsHandlers } from "./api/LabelsHandlers.ts";
import { CommentsHandlers } from "./api/CommentsHandlers.ts";
import { SkillsHandlers } from "./api/SkillsHandlers.ts";
import { BlockerCyclesHandlers } from "./api/BlockerCyclesHandlers.ts";
import { BucketsHandlers } from "./api/BucketsHandlers.ts";
import { ApprovalCommitsHandlers } from "./api/ApprovalCommitsHandlers.ts";
import { OutgoingChangesHandlers } from "./api/OutgoingChangesHandlers.ts";
import { TrustHandlers } from "./api/TrustHandlers.ts";
import { NoticesHandlers } from "./api/NoticesHandlers.ts";
import { SwitchControlHandlers, SwitchesHandlers } from "./api/SwitchesHandlers.ts";
import { PauseControlHandlers, PausesHandlers } from "./api/PausesHandlers.ts";
import { KeptHandlers } from "./api/KeptHandlers.ts";
import { SessionEndHandlers } from "./api/SessionEndHandlers.ts";
import { SessionLimitsHandlers } from "./api/SessionLimitsHandlers.ts";
import { SessionOpenHandlers } from "./api/SessionOpenHandlers.ts";
import { SessionRepliesHandlers } from "./api/SessionRepliesHandlers.ts";
import { SessionsHandlers } from "./api/SessionsHandlers.ts";
import { RepositoryFilesHandlers } from "./api/RepositoryFilesHandlers.ts";
import { SkillUsageHandlers } from "./api/SkillUsageHandlers.ts";
import { SlotsHandlers } from "./api/SlotsHandlers.ts";
import { DrainHandlers } from "./api/DrainHandlers.ts";
import { StepsHandlers } from "./api/StepsHandlers.ts";
import { TranscriptRowsHandlers } from "./api/TranscriptRowsHandlers.ts";
import { TurnUsageHandlers } from "./api/TurnUsageHandlers.ts";
import { DiagnosersHandlers } from "./api/DiagnosersHandlers.ts";
import { OperatorsHandlers } from "./api/OperatorsHandlers.ts";
import { ResearchersHandlers } from "./api/ResearchersHandlers.ts";
import { JudgesHandlers } from "./api/JudgesHandlers.ts";
import { ReviewersHandlers } from "./api/ReviewersHandlers.ts";
import { TriagersHandlers } from "./api/TriagersHandlers.ts";
import { CuratorsHandlers } from "./api/CuratorsHandlers.ts";
import { QueryErrorsLayer, UsageHandlers } from "./api/UsageHandlers.ts";
import { RequestLimitsLayer, VoiceHandlers } from "./api/VoiceHandlers.ts";

declare const MOBIUS_RELEASE: string;

export const Release = Context.Reference<string>("mobius/server/Release", {
  defaultValue: () => (typeof MOBIUS_RELEASE !== "undefined" ? MOBIUS_RELEASE : ""),
});

export const InternalHandlers = HttpApiBuilder.group(
  Api,
  "internal",
  Effect.fn(function* (handlers) {
    const database = yield* Database;
    const release = yield* Release;

    return handlers.handle("health", () =>
      database.ping.pipe(Effect.as(HealthResponse.make({ data: { ok: true, release } }))),
    );
  }),
);

const Routes = HttpApiBuilder.layer(Api).pipe(
  Layer.provide([
    InternalHandlers,
    AccessHandlers,
    UsageHandlers,
    DevicesHandlers,
    VoiceHandlers,
    AgentsHandlers,
    McpServersHandlers,
    MemoryHandlers,
    SessionsHandlers,
    SessionOpenHandlers,
    SessionEndHandlers,
    ResearchersHandlers,
    DiagnosersHandlers,
    TriagersHandlers,
    JudgesHandlers,
    ReviewersHandlers,
    CuratorsHandlers,
    OperatorsHandlers,
    SessionLimitsHandlers,
    SessionRepliesHandlers,
    McpHostHandlers,
    SlotsHandlers,
    PausesHandlers,
    PauseControlHandlers,
    TurnUsageHandlers,
    StepsHandlers,
    ChecksHandlers,
    StartCheckHandlers,
    RepositoryFilesHandlers,
    DrainHandlers,
    TranscriptRowsHandlers,
    KeptHandlers,
    HarnessesHandlers,
    HarnessReadsHandlers,
    IssueSettingsHandlers,
    IssueBindingsHandlers,
    RolesHandlers,
    RoleReadsHandlers,
    SkillUsageHandlers,
    SkillsHandlers,
    SwitchesHandlers,
    WorkstreamRoutesHandlers,
    SwitchControlHandlers,
    InboxHandlers,
    InboxItemsHandlers,
    NoticesHandlers,
    DeploymentTodosHandlers,
    IssueStartsHandlers,
    IssueTriageHandlers,
    CopyStateHandlers,
    IncomingEventsHandlers,
    IncomingChangesHandlers,
    IncomingTreeChangesHandlers,
    TreeCheckHandlers,
    CopyTreeHandlers,
    FailureRecordsHandlers,
    CiBreaksHandlers,
    CiStopsHandlers,
    RecordIssuesHandlers,
    IssueCreateHandlers,
    WorkstreamCreateHandlers,
    WorkstreamsHandlers,
    WorkstreamCloseHandlers,
    LabelsHandlers,
    CommentsHandlers,
    TrustHandlers,
    BlockerCyclesHandlers,
    BucketsHandlers,
    ApprovalCommitsHandlers,
    OutgoingChangesHandlers,
  ]),
  Layer.provide([QueryErrorsLayer, RequestLimitsLayer]),
);

export const HttpServerLayer = HttpRouter.serve(Routes).pipe(
  Layer.provide(BunHttpServer.layerConfig({ unix: Config.String("MOBIUS_SOCKET") })),
);
