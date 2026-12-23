import { Result, Schema } from "effect";
import { InboxItemKind } from "@/api/api.gen";
import * as Composer from "@/composer";
import { Model as TextSelection } from "@/ui/selection";
import { chatDraftKey } from "@/lib/draft";
import { StoreFailed } from "@/lib/effects";
import { type InboxRow, inboxRows } from "@/lib/inboxRows";
import * as WorkstreamSetup from "@/workstreamSetup/model";
import type { Flags } from "./flags";
import {
  ChatMessage,
  type DraftInboxItem,
  Failure,
  InboxItem,
  OtherTexts,
  Panel,
  Selection,
  TodoListTarget,
  TrayRunning,
  Waiting,
  Workstream,
} from "./schemas";

export type TaskRef = { readonly repository: string; readonly number: number };

const issueLink = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)$/;

// The open task that the issue link of an attached card names.
export function taskOfLink(link: string | undefined, tasks: readonly TaskRef[]) {
  const match = link === undefined ? null : issueLink.exec(link);
  return match
    ? tasks.find((task) => task.repository === match[1] && task.number === Number(match[2]))
    : undefined;
}

export const retryDelays = [2000, 5000, 10_000, 30_000];

// A pull request, a todo and an owner action with a pull request show the pull request. Each other item shows its
// issue.
export function itemReference(item: InboxItem) {
  const ofPullRequest =
    item.kind === InboxItemKind.ready_for_review ||
    item.kind === InboxItemKind.todo ||
    (item.kind === InboxItemKind.owner_action && item.pullRequestUrl !== "");
  return {
    reference: !item.issue ? "" : ofPullRequest ? `PR #${item.pullRequest}` : `#${item.issue}`,
    link: ofPullRequest ? item.pullRequestUrl : item.link,
  };
}

// The owner of the selection Watch of a part of the dialog of an item, and of the text of a question card or an action
// card. A message gives its id as the owner.
export const dialogOwner = (part: string) => `dialog:${part}`;

export const cardOwner = (kind: "question" | "action", messageId: number) => `${kind}:${messageId}`;

export const isMissingWorkstream = (item: InboxItem) =>
  item.kind === InboxItemKind.missing_maintenance || item.kind === InboxItemKind.missing_skills;

// The panel of these items has an optional note, and the Send button needs no text.
export const hasNote = (item: InboxItem) =>
  item.todo !== null ||
  item.kind === InboxItemKind.owner_action ||
  item.kind === InboxItemKind.stopped;

// The index of the option "Other" that the sheet adds after the options of each question.
export const otherOption = -1;

// The selected options of a question. "Other" with an empty text is no selection.
export function chosenOptions(
  model: Pick<Model, "selectedOptions" | "otherTexts">,
  question: number,
) {
  return (model.selectedOptions[question] ?? []).filter(
    (option) => option !== otherOption || (model.otherTexts[question] ?? "").trim() !== "",
  );
}

export function hasSelection(model: Pick<Model, "selectedOptions" | "otherTexts">) {
  return Object.keys(model.selectedOptions).some(
    (question) => chosenOptions(model, Number(question)).length > 0,
  );
}

export function draftInboxItem(item: InboxItem): DraftInboxItem {
  const { reference, link } = itemReference(item);
  return { id: item.id, reference, title: item.title, reason: item.reason, link };
}

// The label of the popover of a selection. A quote from the dialog of an item with a field goes into that field.
export function quoteLabel(model: Model) {
  const panel = model.activePanel;
  if (!model.selection?.owner.startsWith("dialog:") || panel?.type !== "answer") {
    return "Add to chat";
  }
  return panel.item.action || hasNote(panel.item) ? "Add to the note" : "Add to the answer";
}

export type { Failure, Waiting } from "./schemas";

// A read that the server made between the chat message of a question and its Inbox item has no question, and it can
// come after the live message that has it.
export function upsert(list: readonly ChatMessage[], message: ChatMessage): readonly ChatMessage[] {
  const known = list.find((other) => other.id === message.id);
  if (
    known &&
    (known.text.length > message.text.length ||
      (known.deliveredAt &&
        !message.deliveredAt &&
        !(message.failedAt && new Date(message.failedAt) > new Date(known.deliveredAt))) ||
      (known.stoppedAt && !message.stoppedAt) ||
      (known.question && !message.question) ||
      (known.action && !message.action) ||
      (known.question?.dismissedAt && !message.question?.dismissedAt))
  ) {
    return list;
  }
  return [...list.filter((other) => other.id !== message.id), message].toSorted(
    (a, b) => a.id - b.id,
  );
}

export const authorLabel = (message: ChatMessage) =>
  message.author !== "tell_owner"
    ? message.author
    : message.workstream === 0
      ? "Coordinator"
      : "Lead";

export const countsAsUnread = (message: ChatMessage) =>
  message.author !== "Owner" && message.author !== "Event" && message.author !== "Record";

const ChatModelSchema = Schema.Struct({
  organization: Schema.String,
  repository: Schema.String,
  workstream: Schema.Number,
  agent: Schema.String,
  unread: Schema.NullOr(Schema.Number),
  brief: Schema.NullOr(Workstream),
  trayItems: Schema.Array(InboxItem),
  workstreams: Schema.NullOr(Schema.Array(Workstream)),
  openUnread: Schema.NullOr(Schema.Number),
  // The newest message of the agent that the page marked as seen. A message is marked one time.
  seenMessage: Schema.Number,
  messages: Schema.Array(ChatMessage),
  loaded: Schema.Boolean,
  older: Schema.Boolean,
  loadingOlder: Schema.Boolean,
  writing: Schema.Boolean,
  stoppable: Schema.Boolean,
  pausedUntil: Schema.NullOr(Schema.String),
  failure: Schema.String,
  error: Schema.NullOr(Schema.String),
  stopping: Schema.Boolean,
  queue: Schema.Array(Waiting),
  queueLoaded: Schema.Boolean,
  attempt: Schema.NullOr(Failure),
  failureCount: Schema.Number,
  retrySequence: Schema.Number,
  briefMeasured: Schema.Boolean,
  briefOpen: Schema.Boolean,
  briefLong: Schema.Boolean,
  openEvents: Schema.Array(Schema.Number),
  trayCollapsed: Schema.Boolean,
  todoList: Schema.NullOr(TodoListTarget),
  trayError: Schema.String,
  trayRunning: Schema.Record(Schema.Number, TrayRunning),
  trayMerging: Schema.Record(Schema.Number, Schema.Boolean),
  trayRefusals: Schema.Record(Schema.Number, Schema.String),
  composer: Composer.Model,
  selection: TextSelection,
  workstreamSetup: WorkstreamSetup.Model,
  stopReady: Schema.Boolean,
  closedPanel: Schema.NullOr(Panel),
  activePanel: Schema.NullOr(Panel),
  selectedOptions: Selection,
  otherTexts: OtherTexts,
  // The field of the open answer panel. A request error stays in its sendError.
  answerComposer: Schema.NullOr(Composer.Model),
  answerErrorAwaitsRow: Schema.Boolean,
  requesting: Schema.Array(Schema.Number),
  showRemovedText: Schema.Boolean,
  briefActionBrief: Schema.String,
  briefActionTitle: Schema.String,
  recurringActionText: Schema.String,
  recurringActionCron: Schema.String,
});

export const Model = ChatModelSchema;
export type Model = Schema.Schema.Type<typeof Model>;

export function todoRowOf(
  items: readonly InboxItem[],
  target: TodoListTarget | null,
): InboxRow | undefined {
  if (!target) return undefined;
  return inboxRows(items.filter((item) => !item.action || item.action.state === "pending")).find(
    (row) =>
      row.todos.length > 0 &&
      row.item.repository === target.repository &&
      row.item.pullRequest === target.pullRequest,
  );
}

const savedTrayCollapsed = () =>
  Result.try({
    try: () => localStorage.getItem("tray") === "collapsed",
    catch: (cause) => new StoreFailed({ message: String(cause) }),
  }).pipe(Result.getOrElse(() => false));

export function initialModel(flags: Flags): Model {
  return {
    organization: flags.organization,
    repository: flags.repository,
    workstream: flags.workstream,
    agent: flags.agent,
    unread: null,
    brief: null,
    trayItems: [],
    workstreams: null,
    openUnread: null,
    seenMessage: 0,
    messages: [],
    loaded: false,
    older: false,
    loadingOlder: false,
    writing: false,
    stoppable: false,
    pausedUntil: null,
    failure: "",
    error: null,
    stopping: false,
    queue: [],
    queueLoaded: false,
    attempt: null,
    failureCount: 0,
    retrySequence: 0,
    briefMeasured: false,
    briefOpen: false,
    briefLong: false,
    openEvents: [],
    trayCollapsed: savedTrayCollapsed(),
    todoList: null,
    trayError: "",
    trayRunning: {},
    trayMerging: {},
    trayRefusals: {},
    composer: Composer.initialModel({
      draftKey: chatDraftKey(flags.organization, flags.repository, flags.workstream),
      instance: "chat",
      sends: "outbox",
      label: `Message to the ${flags.agent}`,
      placeholder: `Write to the ${flags.agent}`,
      organization: flags.organization,
      repository: flags.repository,
      workstream: flags.workstream,
    }),
    selection: null,
    workstreamSetup: WorkstreamSetup.initialModel(flags.organization),
    stopReady: false,
    closedPanel: null,
    activePanel: null,
    selectedOptions: {},
    otherTexts: {},
    answerComposer: null,
    answerErrorAwaitsRow: false,
    requesting: [],
    showRemovedText: false,
    briefActionBrief: "",
    briefActionTitle: "",
    recurringActionText: "",
    recurringActionCron: "",
  };
}
