import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";

export const InboxItem = Schema.Struct({
  id: Schema.Int,
  kind: Schema.String,
  organization: Schema.String,
  repository: Schema.String,
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
  issue: Schema.Int,
  pullRequest: Schema.Int,
  title: Schema.String,
  reason: Schema.String,
  text: Schema.String,
  link: Schema.String,
  time: Schema.String,
  dismissedAt: Schema.NullOr(Schema.String),
  reportLink: Schema.String,
  chatMessage: Schema.NullOr(Schema.Int),
  merging: Schema.Int,
  mergeRefusal: Schema.String,
  questions: Schema.String,
  answer: Schema.String,
  withdrawn: Schema.Int,
  metadata: Schema.String,
  answeredInChat: Schema.Int,
});

// A new item has the kind and the texts. The Inbox adds the time. merging is 0 for an item that is not merging.
export const NewInboxItem = Schema.Struct({
  kind: Schema.String,
  organization: Schema.String,
  repository: Schema.String,
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
  issue: Schema.Int,
  pullRequest: Schema.Int,
  title: Schema.String,
  reason: Schema.String,
  text: Schema.String,
  link: Schema.String,
  merging: Schema.Int,
  questions: Schema.String,
  chatMessage: Schema.optional(Schema.Int),
});

export const AskedQuestion = Schema.Struct({
  organization: Schema.String,
  repository: Schema.String,
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
  issue: Schema.Int,
  title: Schema.String,
  text: Schema.String,
  questions: Schema.String,
  link: Schema.String,
  comment: Schema.String,
});

const done = Schema.Struct({});
const IssueRequest = Schema.Struct({ repository: Schema.String, issue: Schema.Int });
const Items = Schema.Struct({ items: Schema.Array(InboxItem) });

export class InboxApiGroup extends HttpApiGroup.make("inbox").add(
  HttpApiEndpoint.post("addInboxItem", "/internal/inbox/add", {
    payload: NewInboxItem,
    success: InboxItem,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("askQuestion", "/internal/inbox/ask", {
    payload: AskedQuestion,
    success: Schema.Struct({ comment: Schema.Int, labels: Schema.Int }),
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("dismissInboxItem", "/internal/inbox/dismiss", {
    payload: Schema.Struct({ id: Schema.Int }),
    success: done,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("dismissIssueItems", "/internal/inbox/dismiss-issue-items", {
    payload: Schema.Struct({ ...IssueRequest.fields, kinds: Schema.Array(Schema.String) }),
    success: done,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("openIssueItems", "/internal/inbox/open-issue-items", {
    payload: Schema.Struct({ ...IssueRequest.fields, kinds: Schema.Array(Schema.String) }),
    success: Items,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("hasOpenQuestion", "/internal/inbox/has-open-question", {
    payload: IssueRequest,
    success: Schema.Struct({ has: Schema.Boolean }),
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("reopenStoppedItem", "/internal/inbox/reopen-stopped", {
    payload: Schema.Struct({ id: Schema.Int }),
    success: done,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("closeInboxItems", "/internal/inbox/close", {
    payload: Schema.Struct({ repository: Schema.String }),
    success: done,
    error: [GitHubError, UnknownRepository, DatabaseError],
  }),
  HttpApiEndpoint.post("mergingPullRequests", "/internal/inbox/merging-pull-requests", {
    payload: Schema.Struct({ repository: Schema.String }),
    success: Schema.Struct({ numbers: Schema.Array(Schema.Int) }),
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("openReadyItems", "/internal/inbox/open-ready-items", {
    payload: IssueRequest,
    success: Items,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("setMergeItems", "/internal/inbox/set-merge", {
    payload: Schema.Struct({
      ...IssueRequest.fields,
      merging: Schema.Int,
      reason: Schema.String,
    }),
    success: done,
    error: DatabaseError,
  }),
) {}
