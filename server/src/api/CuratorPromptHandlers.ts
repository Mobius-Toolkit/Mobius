import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { CuratorPrompt } from "../CuratorPrompt.ts";
import { Api } from "./Api.ts";

export const CuratorPromptHandlers = HttpApiBuilder.group(
  Api,
  "curatorPrompt",
  Effect.fn(function* (handlers) {
    const prompt = yield* CuratorPrompt;

    return handlers.handle("curatorPrompt", ({ payload }) => prompt.sections(payload));
  }),
);
