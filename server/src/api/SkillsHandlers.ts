import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Changelog } from "../Changelog.ts";
import { SkillProposals } from "../SkillProposals.ts";
import { SkillReview } from "../SkillReview.ts";
import { Api } from "./Api.ts";
import { SkillsFailed } from "./Skills.ts";

export const SkillsHandlers = HttpApiBuilder.group(
  Api,
  "skills",
  Effect.fn(function* (handlers) {
    const changelog = yield* Changelog;
    const proposals = yield* SkillProposals;
    const review = yield* SkillReview;

    return handlers
      .handle("sendChangelog", ({ payload }) => changelog.send(payload.release).pipe(Effect.as({})))
      .handle("proposeSkill", ({ payload }) =>
        proposals
          .propose(payload)
          .pipe(
            Effect.catchTag("GoSocketError", (error) =>
              Effect.fail(new SkillsFailed({ error: error.message })),
            ),
          ),
      )
      .handle("rejectSkillProposal", ({ payload }) => proposals.reject(payload))
      .handle("skillRejections", ({ payload }) =>
        proposals
          .rejectionsSection(payload.organization)
          .pipe(Effect.map((section) => ({ section }))),
      )
      .handle("reviewSkills", ({ payload }) => review.review(payload).pipe(Effect.as({})));
  }),
);
