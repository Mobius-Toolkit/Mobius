import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { SkillUsage } from "../SkillUsage.ts";
import { Api } from "./Api.ts";
import { SkillUsageFailed } from "./SkillUsage.ts";

export const SkillUsageHandlers = HttpApiBuilder.group(
  Api,
  "skillUsage",
  Effect.fn(function* (handlers) {
    const skills = yield* SkillUsage;

    return handlers
      .handle("readSkillUsage", ({ payload }) =>
        skills
          .usage(payload)
          .pipe(
            Effect.catchTag("GoSocketError", (error) =>
              Effect.fail(new SkillUsageFailed({ error: error.message })),
            ),
          ),
      )
      .handle("moveOldSkillUses", () => skills.moveOld.pipe(Effect.as({})));
  }),
);
