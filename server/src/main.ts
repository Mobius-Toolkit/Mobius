import { BunHttpClient, BunRuntime, BunServices } from "@effect/platform-bun";
import { Layer } from "effect";
import { AcpRunner } from "./AcpRunner.ts";
import { Access } from "./Access.ts";
import { Agents } from "./Agents.ts";
import { Checks } from "./Checks.ts";
import { Database } from "./Database.ts";
import { Devices } from "./Devices.ts";
import { Git } from "./Git.ts";
import { GitHub } from "./GitHub.ts";
import { GitLock } from "./GitLock.ts";
import { GoSession } from "./GoSession.ts";
import { Changelog } from "./Changelog.ts";
import { GoNotices } from "./GoNotices.ts";
import { GoSkills } from "./GoSkills.ts";
import { Inbox } from "./Inbox.ts";
import { InboxItems } from "./InboxItems.ts";
import { IssueCreate } from "./IssueCreate.ts";
import { WorkstreamCreate } from "./WorkstreamCreate.ts";
import { Workstreams } from "./Workstreams.ts";
import { WorkstreamClose } from "./WorkstreamClose.ts";
import { WorkstreamRoutes } from "./WorkstreamRoutes.ts";
import { IssueStarts } from "./IssueStarts.ts";
import { CopyState } from "./CopyState.ts";
import { IncomingEvents } from "./IncomingEvents.ts";
import { IncomingChanges } from "./IncomingChanges.ts";
import { IncomingTreeChanges } from "./IncomingTreeChanges.ts";
import { TreeCheck } from "./TreeCheck.ts";
import { CopyTree } from "./CopyTree.ts";
import { FailureRecords } from "./FailureRecords.ts";
import { CiBreaks } from "./CiBreaks.ts";
import { RecordIssues } from "./RecordIssues.ts";
import { IssueTriage } from "./IssueTriage.ts";
import { Labels } from "./Labels.ts";
import { Comments } from "./Comments.ts";
import { BlockerCycles } from "./BlockerCycles.ts";
import { Buckets } from "./Buckets.ts";
import { ApprovalCommits } from "./ApprovalCommits.ts";
import { OutgoingChanges } from "./OutgoingChanges.ts";
import { Trust } from "./Trust.ts";
import { GoSocket } from "./GoSocket.ts";
import { GoIssueBindings } from "./GoIssueBindings.ts";
import { GoRoles } from "./GoRoles.ts";
import { HarnessChoices } from "./HarnessChoices.ts";
import { Hangs } from "./Hangs.ts";
import { Housekeeper } from "./Housekeeper.ts";
import { IssueBindings } from "./IssueBindings.ts";
import { SessionBinding } from "./SessionBinding.ts";
import { KeptSessions } from "./KeptSessions.ts";
import { Load } from "./Load.ts";
import { McpHost } from "./McpHost.ts";
import { McpOAuth } from "./McpOAuth.ts";
import { McpServers } from "./McpServers.ts";
import { Memory } from "./Memory.ts";
import { RepositoryFiles } from "./RepositoryFiles.ts";
import { RoleReads } from "./RoleReads.ts";
import { Roles } from "./Roles.ts";
import { Diagnosers } from "./Diagnosers.ts";
import { GoResearchers } from "./GoResearchers.ts";
import { Operators } from "./Operators.ts";
import { Researchers } from "./Researchers.ts";
import { GoJudges } from "./GoJudges.ts";
import { GoTriagers } from "./GoTriagers.ts";
import { GoCurators } from "./GoCurators.ts";
import { Curators } from "./Curators.ts";
import { Judges } from "./Judges.ts";
import { GoReviewers } from "./GoReviewers.ts";
import { Reviewers } from "./Reviewers.ts";
import { Triagers } from "./Triagers.ts";
import { Session } from "./Session.ts";
import { SessionEnd } from "./SessionEnd.ts";
import { SessionOpen } from "./SessionOpen.ts";
import { SessionLimits } from "./SessionLimits.ts";
import { SessionReplies } from "./SessionReplies.ts";
import { SessionSkills } from "./SessionSkills.ts";
import { SessionTurns } from "./SessionTurns.ts";
import { Pauses } from "./Pauses.ts";
import { HttpServerLayer } from "./Http.ts";
import { CuratorPrompt } from "./CuratorPrompt.ts";
import { SkillProposals } from "./SkillProposals.ts";
import { SkillReview } from "./SkillReview.ts";
import { SkillUsage } from "./SkillUsage.ts";
import { Slots } from "./Slots.ts";
import { Drain } from "./Drain.ts";
import { SessionHolds } from "./SessionHolds.ts";
import { SkillCopy } from "./SkillCopy.ts";
import { MissingWorkstreams } from "./MissingWorkstreams.ts";
import { DeploymentTodos } from "./DeploymentTodos.ts";
import { OpenRequests } from "./OpenRequests.ts";
import { StopNotices } from "./StopNotices.ts";
import { Switches } from "./Switches.ts";
import { CoordinatorAsk } from "./CoordinatorAsk.ts";
import { Withdraw } from "./Withdraw.ts";
import { Steps } from "./Steps.ts";
import { TurnUsage } from "./TurnUsage.ts";
import { Transcript } from "./Transcript.ts";
import { TranscriptWriter } from "./TranscriptWriter.ts";
import { Usage } from "./Usage.ts";
import { Voice } from "./Voice.ts";

const Holds = SessionHolds.layer.pipe(Layer.provide([Drain.layer, GoSession.layer]));

const MemoryLive = Memory.layer.pipe(Layer.provide([GitHub.layer, GoSocket.layer]));
const SkillUsageLive = SkillUsage.layer.pipe(Layer.provide(GoSocket.layer));
const FilesLive = RepositoryFiles.layer.pipe(
  Layer.provide([Git.layer, GitLock.layer, GitHub.layer, MemoryLive]),
);
const SkillCopyLive = SkillCopy.layer.pipe(
  Layer.provide([Git.layer, GitLock.layer, GitHub.layer, FilesLive]),
);

const PausesLive = Pauses.layer.pipe(Layer.provide([Slots.layer, RoleReads.layer]));
const KeptLive = KeptSessions.layer.pipe(
  Layer.provide([AcpRunner.layer, McpHost.layer, TurnUsage.layer, GoSession.layer]),
);
const HarnessLive = HarnessChoices.layer.pipe(Layer.provide(AcpRunner.layer));
const InboxLive = Inbox.layer.pipe(Layer.provide([GitHub.layer, GoNotices.layer, GoSocket.layer]));
const DeploymentTodosLive = DeploymentTodos.layer.pipe(
  Layer.provide([GitHub.layer, GoNotices.layer, GoSocket.layer, GoSession.layer, InboxLive]),
);
const MissingWorkstreamsLive = MissingWorkstreams.layer.pipe(
  Layer.provide([GitHub.layer, GoNotices.layer, InboxLive]),
);
const AccessLive = Access.layer.pipe(
  Layer.provide([
    AcpRunner.layer,
    GoRoles.layer,
    PausesLive,
    Slots.layer,
    RoleReads.layer,
    GitHub.layer,
    InboxLive,
  ]),
);
const RolesLive = Roles.layer.pipe(
  Layer.provide([
    GoRoles.layer,
    GoSocket.layer,
    PausesLive,
    KeptLive,
    Slots.layer,
    HarnessLive,
    AccessLive,
    RoleReads.layer,
  ]),
);

const SessionBindingLive = SessionBinding.layer.pipe(Layer.provide(RolesLive));

const HarnessRoleLive = Layer.mergeAll(
  AcpRunner.layer,
  McpHost.layer,
  Session.layer.pipe(Layer.provide([AcpRunner.layer, PausesLive, GoSession.layer, Holds])),
  SessionBindingLive,
  SessionEnd.layer.pipe(Layer.provide([Slots.layer, TurnUsage.layer, Drain.layer, Holds])),
  Holds,
  SessionOpen.layer.pipe(
    Layer.provide([
      AcpRunner.layer,
      McpHost.layer,
      Slots.layer,
      Drain.layer,
      Steps.layer,
      GoSession.layer,
      Holds,
      SkillCopyLive,
    ]),
  ),
  Steps.layer,
);

const TriagersLive = Triagers.layer.pipe(
  Layer.provide([HarnessRoleLive, GitHub.layer, Drain.layer, GoTriagers.layer]),
);

const JudgesLive = Judges.layer.pipe(
  Layer.provide([HarnessRoleLive, FilesLive, Git.layer, GitLock.layer, GoJudges.layer]),
);

const ReviewersLive = Reviewers.layer.pipe(
  Layer.provide([HarnessRoleLive, FilesLive, Git.layer, GitLock.layer, GoReviewers.layer]),
);

const IssueCreateLive = IssueCreate.layer.pipe(
  Layer.provide([GitHub.layer, GoSocket.layer, GoSession.layer, Slots.layer]),
);

const CopyStateLive = CopyState.layer.pipe(Layer.provide(GoSocket.layer));

const OutgoingChangesLive = OutgoingChanges.layer.pipe(
  Layer.provide([
    GitHub.layer,
    GoSocket.layer,
    GoNotices.layer,
    CopyStateLive,
    IncomingEvents.layer,
  ]),
);

const CopyTreeLive = CopyTree.layer.pipe(
  Layer.provide([
    GitHub.layer,
    TreeCheck.layer.pipe(Layer.provide([GitHub.layer, GoSocket.layer, CopyStateLive])),
  ]),
);

const WorkstreamsLive = Workstreams.layer.pipe(
  Layer.provide([
    GitHub.layer,
    GoSocket.layer,
    GoSession.layer,
    CopyTreeLive,
    CopyStateLive,
    OutgoingChangesLive,
  ]),
);

const IssueStartsLive = IssueStarts.layer.pipe(Layer.provide([GitHub.layer, GoSocket.layer]));

const TreeCheckLive = TreeCheck.layer.pipe(
  Layer.provide([GitHub.layer, GoSocket.layer, CopyStateLive]),
);

const RecordIssuesLive = RecordIssues.layer.pipe(
  Layer.provide([GitHub.layer, GoSocket.layer, IssueCreateLive, OutgoingChangesLive]),
);

const SwitchesLive = Switches.layer.pipe(Layer.provide([GoSocket.layer, Slots.layer]));

const CuratorsLive = Curators.layer.pipe(
  Layer.provide([
    HarnessRoleLive,
    GitHub.layer,
    MemoryLive,
    SkillProposals.layer.pipe(Layer.provide([GitHub.layer, GoSkills.layer])),
    CuratorPrompt.layer,
    Git.layer,
    GitLock.layer,
    GoCurators.layer,
    IssueCreateLive,
  ]),
);

const WorkstreamCloseLive = WorkstreamClose.layer.pipe(
  Layer.provide([
    GitHub.layer,
    GoSocket.layer,
    OutgoingChangesLive,
    InboxLive,
    IssueStartsLive,
    IncomingEvents.layer,
    TreeCheckLive,
    Trust.layer,
    WorkstreamsLive,
    CopyTreeLive,
    CuratorsLive,
  ]),
);

const IssueBindingsLive = IssueBindings.layer.pipe(
  Layer.provide([
    GoIssueBindings.layer,
    GoSocket.layer,
    Slots.layer,
    RolesLive,
    SessionBindingLive,
  ]),
);

const WorkstreamRoutesLive = WorkstreamRoutes.layer.pipe(
  Layer.provide([
    GitHub.layer,
    GoSocket.layer,
    IssueBindingsLive,
    WorkstreamsLive,
    WorkstreamCloseLive,
  ]),
);

const Application = Layer.mergeAll(
  HttpServerLayer.pipe(
    Layer.provide([
      Usage.layer,
      Devices.layer,
      Voice.layer,
      Transcript.layer,
      Agents.layer.pipe(Layer.provide(Slots.layer)),
      McpServers.layer,
      McpOAuth.layer,
      MemoryLive,
      AcpRunner.layer,
      Session.layer.pipe(Layer.provide([AcpRunner.layer, PausesLive, GoSession.layer, Holds])),
      SessionOpen.layer.pipe(
        Layer.provide([
          AcpRunner.layer,
          McpHost.layer,
          Slots.layer,
          Drain.layer,
          Steps.layer,
          GoSession.layer,
          Holds,
          SkillCopyLive,
        ]),
      ),
      HarnessLive,
      SkillUsageLive,
      IssueBindingsLive,
      WorkstreamRoutesLive,
      SessionBindingLive,
      Researchers.layer.pipe(Layer.provide([HarnessRoleLive, GoResearchers.layer])),
      Operators.layer.pipe(
        Layer.provide([HarnessRoleLive, McpServers.layer, McpOAuth.layer, GoResearchers.layer]),
      ),
      Diagnosers.layer.pipe(
        Layer.provide([
          HarnessRoleLive,
          GoResearchers.layer,
          FilesLive,
          GitHub.layer,
          Git.layer,
          GitLock.layer,
        ]),
      ),
      RolesLive,
      AccessLive,
      InboxLive,
      Access.schedule.pipe(Layer.provide(AccessLive)),
      McpHost.layer,
      Slots.layer,
      TurnUsage.layer,
      Steps.layer,
      Checks.layer.pipe(
        Layer.provide([
          Slots.layer,
          Drain.layer,
          Holds,
          Steps.layer,
          GoSession.layer,
          McpHost.layer,
          Load.layer,
        ]),
      ),
      FilesLive,
      Drain.layer,
      SessionEnd.layer.pipe(Layer.provide([Slots.layer, TurnUsage.layer, Drain.layer, Holds])),
      PausesLive,
      KeptLive,
      SkillCopyLive,
      SwitchesLive,
      StopNotices.layer.pipe(Layer.provide([GitHub.layer, GoNotices.layer, InboxLive])),
      MissingWorkstreamsLive,
      OpenRequests.layer,
      DeploymentTodosLive,
      InboxItems.layer.pipe(
        Layer.provide([
          InboxLive,
          DeploymentTodosLive,
          MissingWorkstreamsLive,
          GitHub.layer,
          GoNotices.layer,
          GoSocket.layer,
        ]),
      ),
      IssueStarts.layer.pipe(Layer.provide([GitHub.layer, GoSocket.layer])),
      TriagersLive,
      JudgesLive,
      ReviewersLive,
      CuratorsLive,
      IssueTriage.layer.pipe(
        Layer.provide([GitHub.layer, GoSocket.layer, TriagersLive, OutgoingChangesLive]),
      ),
      CopyStateLive,
      IncomingEvents.layer,
      IncomingChanges.layer.pipe(
        Layer.provide([
          GitHub.layer,
          GoSocket.layer,
          OutgoingChangesLive,
          Trust.layer,
          WorkstreamsLive,
          IssueStarts.layer.pipe(Layer.provide([GitHub.layer, GoSocket.layer])),
          IssueTriage.layer.pipe(
            Layer.provide([GitHub.layer, GoSocket.layer, TriagersLive, OutgoingChangesLive]),
          ),
          IncomingTreeChanges.layer.pipe(
            Layer.provide([GitHub.layer, GoSocket.layer, OutgoingChangesLive]),
          ),
          WorkstreamCloseLive,
        ]),
      ),
      IncomingTreeChanges.layer.pipe(
        Layer.provide([GitHub.layer, GoSocket.layer, OutgoingChangesLive]),
      ),
      TreeCheck.layer.pipe(Layer.provide([GitHub.layer, GoSocket.layer, CopyStateLive])),
      FailureRecords.layer.pipe(Layer.provide([GitHub.layer, RecordIssuesLive])),
      RecordIssuesLive,
      CiBreaks.layer.pipe(
        Layer.provide([
          GitHub.layer,
          GoSocket.layer,
          GoNotices.layer,
          IncomingEvents.layer,
          RecordIssuesLive,
          SwitchesLive,
        ]),
      ),
      CopyTreeLive,
      Labels.layer.pipe(Layer.provide(GitHub.layer)),
      Comments.layer.pipe(Layer.provide(GitHub.layer)),
      Trust.layer,
      BlockerCycles.layer.pipe(Layer.provide(GoSession.layer)),
      Buckets.layer.pipe(
        Layer.provide([GitHub.layer, GoSocket.layer, CopyStateLive, IncomingEvents.layer]),
      ),
      ApprovalCommits.layer.pipe(Layer.provide([GitHub.layer, Git.layer, FilesLive])),
      IssueCreateLive,
      OutgoingChangesLive,
      WorkstreamCreate.layer.pipe(Layer.provide([GitHub.layer, GoSocket.layer, GoSession.layer])),
      WorkstreamsLive,
      WorkstreamCloseLive,
      Withdraw.layer.pipe(Layer.provide([GoNotices.layer, InboxLive])),
      CoordinatorAsk.layer.pipe(Layer.provide(InboxLive)),
      Changelog.layer.pipe(Layer.provide([GitHub.layer, GoSkills.layer, MemoryLive])),
      SkillProposals.layer.pipe(Layer.provide([GitHub.layer, GoSkills.layer])),
      CuratorPrompt.layer,
      SkillReview.layer.pipe(Layer.provide([GitHub.layer, GoSkills.layer, SkillUsageLive])),
    ]),
    Layer.provide(
      Hangs.layer.pipe(
        Layer.provideMerge(TranscriptWriter.layer),
        Layer.provideMerge(SessionLimits.layer),
        Layer.provideMerge(SessionReplies.layer),
        Layer.provideMerge(SessionSkills.layer),
        Layer.provideMerge(SessionTurns.layer),
        Layer.provideMerge(TurnUsage.layer),
        Layer.provideMerge(GoSocket.layer),
        Layer.provideMerge(GoSession.layer),
      ),
    ),
  ),
  Housekeeper.schedule.pipe(
    Layer.provide(Housekeeper.layer),
    Layer.provide([GitHub.layer, Git.layer, GitLock.layer]),
  ),
).pipe(Layer.provide(Database.layer), Layer.provide([BunServices.layer, BunHttpClient.layer]));

Layer.launch(Application).pipe(BunRuntime.runMain);
