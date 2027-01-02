import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { ApprovalCommits } from "../ApprovalCommits.ts";
import { Api } from "./Api.ts";

export const ApprovalCommitsHandlers = HttpApiBuilder.group(
  Api,
  "approvalCommits",
  Effect.fn(function* (handlers) {
    const approvalCommits = yield* ApprovalCommits;

    return handlers.handle("approvedHead", ({ payload }) => approvalCommits.approvedHead(payload));
  }),
);
