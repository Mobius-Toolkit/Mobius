import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { SkillCopy } from "../SkillCopy.ts";
import { TurnUsage } from "../TurnUsage.ts";
import { Api } from "./Api.ts";

export const TurnUsageHandlers = HttpApiBuilder.group(
  Api,
  "turnUsage",
  Effect.fn(function* (handlers) {
    const usage = yield* TurnUsage;
    const skills = yield* SkillCopy;

    return handlers
      .handle("continueUsage", ({ payload }) =>
        Effect.all([
          usage.continueSession(payload.from, payload.to),
          skills.carry(payload.from, payload.to),
        ]).pipe(Effect.as({})),
      )
      .handle("forgetUsage", ({ payload }) => usage.forget(payload.session).pipe(Effect.as({})));
  }),
);
