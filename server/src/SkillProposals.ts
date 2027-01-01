import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, type SqlError, SqlSchema } from "effect/sql";
import type { ProposeSkillRequest, RejectSkillRequest, SkillToolAnswer } from "./api/Skills.ts";
import { DatabaseError } from "./api/DatabaseError.ts";
import { GitHub } from "./GitHub.ts";
import { GoSkills } from "./GoSkills.ts";
import type { GoSocketError } from "./GoSocket.ts";

const skillProposalKind = "skill_proposal";
const skillName = /^[a-z0-9][a-z0-9-]*$/;

// The maximum number of characters of all paths and contents of a proposal. A GitHub issue body has a maximum of 65,535
// characters, and the Lead puts the files into one issue body.
const maxSkillProposalSize = 50000;

const refused = (text: string) => ({ text: "", refused: text });

const characters = (text: string) => [...text].length;

const blank = (text: string) => text.trim() === "";

const databaseError = (cause: SqlError.SqlError | Schema.SchemaError) =>
  Effect.fail(new DatabaseError({ cause }));

// codeFence gives a Markdown fence that is longer than each run of backticks in content.
const codeFence = (content: string) => {
  const longest = Math.max(0, ...(content.match(/`+/g) ?? []).map((run) => run.length));
  return "`".repeat(Math.max(3, longest + 1));
};

const checkProposal = (proposal: typeof ProposeSkillRequest.Type.proposal): string => {
  if (!skillName.test(proposal.name)) {
    return `name must match ${skillName.source}.`;
  }
  if (blank(proposal.reason)) {
    return "reason must not be empty.";
  }
  let size = 0;
  const paths: Array<string> = [];
  for (const file of proposal.files) {
    if (blank(file.path) || file.path.startsWith("/") || file.path.split("/").includes("..")) {
      return `The path "${file.path}" must be relative to the skill folder and must not have a .. part.`;
    }
    if (paths.includes(file.path)) {
      return `The path "${file.path}" occurs two times.`;
    }
    paths.push(file.path);
    size += characters(file.path) + characters(file.content);
  }
  if (!paths.includes("SKILL.md")) {
    return "files must have SKILL.md.";
  }
  if (size > maxSkillProposalSize) {
    return `The paths and the contents of files have ${size} characters. The maximum is ${maxSkillProposalSize}.`;
  }
  return "";
};

const proposalText = (request: typeof ProposeSkillRequest.Type) => {
  const { proposal } = request;
  let text = `Proposal for the skill "${proposal.name}".\n\nReason: ${proposal.reason}\n\nSession ${request.session}, role ${request.role}`;
  if (request.repository !== "") {
    text += `, repository ${request.repository}`;
  }
  if (request.issue !== 0) {
    text += `, issue ${request.repository}#${request.issue}`;
  }
  text += ".";
  text +=
    proposal.repository === ""
      ? `\n\nFolder: ${proposal.name}/`
      : `\n\nFolder: repos/${proposal.repository.slice(proposal.repository.lastIndexOf("/") + 1)}/${proposal.name}/`;
  for (const file of proposal.files) {
    const fence = codeFence(file.content);
    text += `\n\nFile ${file.path}:\n${fence}\n${file.content}\n${fence}`;
  }
  return text;
};

// eventRef names an issue of repository as the Lead event of the Workstream does.
const eventRef = (workstreamRepository: string, repository: string, number: number) =>
  repository === workstreamRepository ? `#${number}` : `${repository}#${number}`;

const noWorkstream = (organization: string) =>
  refused(`${organization} has no open Workstream with the label mobius:skills.`);

const Rejection = Schema.Struct({ name: Schema.String, reason: Schema.String });

export class SkillProposals extends Context.Service<
  SkillProposals,
  {
    // propose sends the proposal for the skill repository to the Lead of the Workstream "Skills" of the organization.
    readonly propose: (
      request: typeof ProposeSkillRequest.Type,
    ) => Effect.Effect<typeof SkillToolAnswer.Type, DatabaseError | GoSocketError>;
    // reject stores the rejection of a proposal. Only the Lead of the Workstream "Skills" can call it.
    readonly reject: (
      request: typeof RejectSkillRequest.Type,
    ) => Effect.Effect<typeof SkillToolAnswer.Type, DatabaseError>;
    // rejectionsSection gives the stored rejections of the skills of the organization as a prompt section, or an empty
    // text when the organization has none.
    readonly rejectionsSection: (organization: string) => Effect.Effect<string, DatabaseError>;
  }
>()("mobius/server/SkillProposals") {
  static readonly layer = Layer.effect(
    SkillProposals,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;
      const go = yield* GoSkills;

      const findSkillsWorkstream = SqlSchema.findOneOption({
        Request: Schema.String,
        Result: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
        execute: (organization) => sql`
          SELECT w.repository, CAST(w.number AS INTEGER) AS number FROM workstreams w
          WHERE w.state = 'open' AND w.number IS NOT NULL AND w.skills
            AND substr(w.repository, 1, length(${organization}) + 1) = ${organization} || '/'
          ORDER BY w.number, w.repository
          LIMIT 1`,
      });

      const addRejection = SqlSchema.void({
        Request: Schema.Struct({
          organization: Schema.String,
          name: Schema.String,
          reason: Schema.String,
          rejectedAt: Schema.String,
        }),
        execute: (row) => sql`
          INSERT INTO skill_rejections (organization, name, reason, rejected_at)
          VALUES (${row.organization}, ${row.name}, ${row.reason}, ${row.rejectedAt})
          ON CONFLICT (organization, name)
          DO UPDATE SET reason = excluded.reason, rejected_at = excluded.rejected_at`,
      });

      const listRejections = SqlSchema.findAll({
        Request: Schema.String,
        Result: Rejection,
        execute: (organization) => sql`
          SELECT name, reason FROM skill_rejections WHERE organization = ${organization} ORDER BY name`,
      });

      const propose = Effect.fn("SkillProposals.propose")(
        function* (request: typeof ProposeSkillRequest.Type) {
          const problem = checkProposal(request.proposal);
          if (problem !== "") {
            return refused(problem);
          }
          const { proposal } = request;
          if (request.repeated) {
            return refused(
              `You already sent this proposal for the skill "${proposal.name}" in this session. Do not call propose_skill again with the same input.`,
            );
          }
          if (proposal.repository !== "") {
            const repository = (yield* github.repositories()).find(
              (known) => known.fullName === proposal.repository,
            );
            if (repository === undefined) {
              return refused(`The Mobius App has no access to ${proposal.repository}.`);
            }
            if (repository.owner !== request.organization) {
              return refused(
                `${proposal.repository} is not in the organization ${request.organization}.`,
              );
            }
          }
          const workstream = yield* findSkillsWorkstream(request.organization);
          if (Option.isNone(workstream)) {
            return noWorkstream(request.organization);
          }
          yield* go.addLeadEvent({
            workstreamRepository: workstream.value.repository,
            workstream: workstream.value.number,
            repository: "",
            issue: 0,
            kind: skillProposalKind,
            text: proposalText(request),
          });
          return {
            text: `Sent the proposal to the Lead of the Workstream "Skills" (${workstream.value.repository}#${workstream.value.number}). A change reaches the agents only after the Owner approves its pull request.`,
            refused: "",
          };
        },
        (effect) =>
          effect.pipe(Effect.catchTags({ SqlError: databaseError, SchemaError: databaseError })),
      );

      const reject = Effect.fn("SkillProposals.reject")(
        function* (request: typeof RejectSkillRequest.Type) {
          if (!skillName.test(request.name)) {
            return refused(`name must match ${skillName.source}.`);
          }
          if (blank(request.reason)) {
            return refused("reason must not be empty.");
          }
          const workstream = yield* findSkillsWorkstream(request.organization);
          if (Option.isNone(workstream)) {
            return noWorkstream(request.organization);
          }
          if (
            !request.lead ||
            request.repository !== workstream.value.repository ||
            request.workstream !== workstream.value.number
          ) {
            return refused(
              `Only the Lead of the Workstream "Skills" (${eventRef(request.repository, workstream.value.repository, workstream.value.number)}) can reject a skill proposal.`,
            );
          }
          yield* addRejection({
            organization: request.organization,
            name: request.name,
            reason: request.reason,
            rejectedAt: DateTime.formatIso(yield* DateTime.now),
          });
          return {
            text: `Saved the rejection of the skill "${request.name}". The first prompt of each Curator session of ${request.organization} now has it.`,
            refused: "",
          };
        },
        (effect) =>
          effect.pipe(Effect.catchTags({ SqlError: databaseError, SchemaError: databaseError })),
      );

      const rejectionsSection = Effect.fn("SkillProposals.rejectionsSection")(
        function* (organization: string) {
          const rejections = yield* listRejections(organization);
          if (rejections.length === 0) {
            return "";
          }
          return `# Rejected skill proposals\n\nEach line has the name of the skill folder and the reason of the Lead of the Workstream "Skills" for the rejection.\n\n${rejections
            .map((rejection) => `- ${rejection.name}: ${rejection.reason}\n`)
            .join("")}\n`;
        },
        (effect) =>
          effect.pipe(Effect.catchTags({ SqlError: databaseError, SchemaError: databaseError })),
      );

      return SkillProposals.of({ propose, reject, rejectionsSection });
    }),
  );
}
