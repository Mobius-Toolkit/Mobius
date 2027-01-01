import {
  Array as Arr,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  Order,
  Schema,
} from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import type { SkillReviewRequest } from "./api/Skills.ts";
import type { SkillUsageAnswer } from "./api/SkillUsage.ts";
import { GitHub } from "./GitHub.ts";
import { GoSkills } from "./GoSkills.ts";
import { SkillUsage } from "./SkillUsage.ts";

const skillReviewKind = "skill_review";
const skillReviewInterval = Duration.days(7);
const skillReviewDays = 30;
const manyCopies = 20;
const fewUsesPercent = 10;
const oftenUsed = 3;

export class TimeError extends Schema.TaggedError<TimeError>()("TimeError", {
  time: Schema.String,
}) {}

type Usage = typeof SkillUsageAnswer.Type;
type RoleCount = Usage["roles"][number];

interface Count {
  readonly skill: string;
  readonly role: string;
  had: number;
  used: number;
}

const countOrder = Order.combine(
  Order.mapInput(Order.String, (count: Count) => count.skill),
  Order.mapInput(Order.String, (count: Count) => count.role),
);

// roleCounts adds the sessions of each skill and role of the source over the Harnesses for which Mobius records a skill
// use.
const roleCounts = (
  usage: Usage,
  source: RoleCount["source"],
  unrecorded: ReadonlyArray<string>,
) => {
  const counts = new Map<string, Count>();
  for (const row of usage.roles) {
    if (row.source !== source || unrecorded.includes(row.harness)) {
      continue;
    }
    const key = JSON.stringify([row.skill, row.role]);
    const count = counts.get(key) ?? { skill: row.skill, role: row.role, had: 0, used: 0 };
    count.had += row.had;
    count.used += row.used;
    counts.set(key, count);
  }
  return Arr.sort([...counts.values()], countOrder);
};

const none = (lines: ReadonlyArray<string>) => (lines.length === 0 ? "None\n" : lines.join(""));

// reviewText gives the text of the event skill review. The rules count only the Harnesses for which Mobius records a
// skill use.
const reviewText = (usage: Usage, unrecorded: ReadonlyArray<string>) => {
  const copied = roleCounts(usage, "copied", unrecorded);
  const harness = roleCounts(usage, "harness", unrecorded);

  let text = `Weekly review of the skills for the last ${skillReviewDays} days.\n\n${usage.text}`;

  text += `\n## Many copies, few uses\n\nThe role got the skill in ${manyCopies} or more sessions, and used it in less than ${fewUsesPercent}% of them.\n\n`;
  text += none(
    copied
      .filter((count) => count.had >= manyCopies && count.used * 100 < count.had * fewUsesPercent)
      .map(
        (count) => `- ${count.skill}/, role ${count.role}: Had ${count.had}, Used ${count.used}\n`,
      ),
  );

  text += `\n## No use in ${skillReviewDays} days\n\nNo role used the skill.\n\n`;
  const used = new Map<string, number>();
  for (const count of copied) {
    used.set(count.skill, (used.get(count.skill) ?? 0) + count.used);
  }
  text += none(
    usage.folders
      .filter((folder) => (used.get(folder.folder) ?? 0) === 0)
      .map((folder) => `- ${folder.folder}/\n`),
  );

  text += `\n## Used with no copy\n\nThe role used the skill of the source harness in ${oftenUsed} or more sessions.\n\n`;
  text += none(
    harness
      .filter((count) => count.used >= oftenUsed)
      .map((count) => `- ${count.skill}, role ${count.role}: Used ${count.used}\n`),
  );

  text +=
    "\n## Skills with a problem in the frontmatter\n\nMobius cannot read the frontmatter or metadata.roles of the skill, or metadata.roles has a name that is not a role. A skill with no valid metadata.roles goes to each role.\n\n";
  text += none(
    usage.folders.flatMap((folder) =>
      folder.problems.map((problem) => `- ${folder.folder}/: ${problem}\n`),
    ),
  );
  return text;
};

export class SkillReview extends Context.Service<
  SkillReview,
  {
    // review adds the event skill review to the Skills Workstream of each organization of repositories that has no such
    // event in the last interval. A failure ends the step for the organization, and the next poll runs it again.
    readonly review: (request: typeof SkillReviewRequest.Type) => Effect.Effect<void>;
  }
>()("mobius/server/SkillReview") {
  static readonly layer = Layer.effect(
    SkillReview,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;
      const go = yield* GoSkills;
      const skills = yield* SkillUsage;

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

      const findLastEventTime = SqlSchema.findOneOption({
        Request: Schema.Struct({ repository: Schema.String, workstream: Schema.Int }),
        Result: Schema.Struct({ time: Schema.String }),
        execute: ({ repository, workstream }) => sql`
          SELECT time FROM lead_events
          WHERE repository = ${repository} AND workstream = ${workstream} AND kind = ${skillReviewKind}
          ORDER BY julianday(time) DESC LIMIT 1`,
      });

      const reviewOrganization = Effect.fn("SkillReview.reviewOrganization")(function* (
        organization: string,
        request: typeof SkillReviewRequest.Type,
      ) {
        const workstream = yield* findSkillsWorkstream(organization);
        if (Option.isNone(workstream)) {
          return;
        }
        const hasSkillRepository = (yield* github.repositories()).some(
          (repository) => repository.fullName === `${organization}/mobius-skills`,
        );
        if (!hasSkillRepository) {
          return;
        }
        const to = yield* DateTime.make(request.now).pipe(
          Option.match({
            onNone: () => Effect.fail(new TimeError({ time: request.now })),
            onSome: Effect.succeed,
          }),
        );
        const last = yield* findLastEventTime({
          repository: workstream.value.repository,
          workstream: workstream.value.number,
        });
        if (Option.isSome(last)) {
          const at = DateTime.make(last.value.time);
          if (Option.isNone(at)) {
            return yield* Effect.fail(new TimeError({ time: last.value.time }));
          }
          if (
            DateTime.toEpochMillis(to) - DateTime.toEpochMillis(at.value) <
            Duration.toMillis(skillReviewInterval)
          ) {
            return;
          }
        }
        const usage = yield* skills.usage({
          organization,
          from: DateTime.formatIso(DateTime.subtract(to, { days: skillReviewDays })),
          to: DateTime.formatIso(to),
          unrecorded: request.unrecorded,
        });
        yield* go.addLeadEvent({
          workstreamRepository: workstream.value.repository,
          workstream: workstream.value.number,
          repository: "",
          issue: 0,
          kind: skillReviewKind,
          text: reviewText(usage, request.unrecorded),
          at: request.now,
        });
      });

      const review = Effect.fn("SkillReview.review")(function* (
        request: typeof SkillReviewRequest.Type,
      ) {
        const organizations = Arr.dedupe(
          request.repositories.map((repository) => repository.split("/")[0] ?? ""),
        );
        for (const organization of organizations) {
          yield* reviewOrganization(organization, request).pipe(
            Effect.catch((error) =>
              Effect.logWarning("The review of the skills failed").pipe(
                Effect.annotateLogs({ organization, error: String(error) }),
              ),
            ),
          );
        }
      });

      return SkillReview.of({ review });
    }),
  );
}
