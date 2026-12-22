import { Schema } from "effect";
import { defineMessageUnion } from "foldkit/message";
import * as Composer from "@/composer";
import * as Selection from "@/ui/selection";
import * as WorkstreamSetup from "@/workstreamSetup/message";
import {
  ChatMessage,
  ChatPage,
  ChatState,
  DraftInboxItem,
  InboxItem,
  PendingAction,
  Queued,
  Workstream,
} from "./schemas";

export const Message = defineMessageUnion({
  ReceivedUnread: { unread: Schema.NullOr(Schema.Number) },
  ReceivedBrief: { brief: Schema.NullOr(Workstream) },
  ReceivedTrayItems: { items: Schema.Array(InboxItem) },
  ReceivedWorkstreams: { workstreams: Schema.NullOr(Schema.Array(Workstream)) },

  ConnectionOpened: {},
  ReceivedLiveMessage: { message: ChatMessage },
  ReceivedLiveChatState: { state: ChatState },
  ReceivedLiveAction: { action: PendingAction },
  ReceivedLiveQuestion: { question: InboxItem },

  PageLoaded: {
    page: ChatPage,
    isInitial: Schema.Boolean,
    sent: Schema.optional(Schema.String),
  },
  OlderPageLoaded: { page: ChatPage },
  PageFailed: { error: Schema.String, sent: Schema.optional(Schema.String) },
  ListNearTop: {},

  QueueLoaded: { items: Schema.Array(Queued) },
  QueueFailed: { error: Schema.String },
  SendAttemptSucceeded: { id: Schema.String },
  SendAttemptFailed: { id: Schema.String, error: Schema.String, retryAt: Schema.Number },
  RetryDue: { id: Schema.String, sequence: Schema.Number },
  RetryNowClicked: {},
  DiscardQueuedClicked: { id: Schema.String },
  CompletedRemoveQueued: { id: Schema.String },
  OutboxChanged: {},

  StopChatCompleted: { error: Schema.NullOr(Schema.String) },

  GotComposerMessage: { message: Composer.Message },
  GotAnswerComposerMessage: { message: Composer.Message },
  DraftInboxItemAdded: { item: DraftInboxItem },
  CompletedSaveDraft: {},

  GotSelectionMessage: { message: Selection.Message },

  GotWorkstreamSetupMessage: { message: WorkstreamSetup.Message },

  BriefToggled: {},
  EventToggled: { id: Schema.Number },
  BriefMeasured: { long: Schema.Boolean },
  TrayToggled: {},
  CompletedSaveTrayState: {},

  OpenAnswerPanel: { item: InboxItem, workstreamTitle: Schema.optional(Schema.String) },
  OpenDetailsPanel: {
    item: InboxItem,
    workstreamTitle: Schema.optional(Schema.String),
    fromTray: Schema.optional(Schema.Boolean),
  },
  ClosePanel: {},
  CompletedFocusPanel: {},
  OptionToggled: {
    questionIndex: Schema.Number,
    optionIndex: Schema.Number,
    multiple: Schema.Boolean,
  },
  OtherTextChanged: { questionIndex: Schema.Number, text: Schema.String },
  CompletedFocusOther: {},
  AnswerCompleted: { id: Schema.Number, error: Schema.String },
  ActionDecided: { decision: Schema.String },
  ActionCompleted: { id: Schema.Number, action: PendingAction },
  ActionFailed: { id: Schema.Number, error: Schema.String },
  TrayActionDone: {
    id: Schema.Number,
    kind: Schema.Literals(["action", "dismiss", "merge"]),
    error: Schema.String,
    merging: Schema.Boolean,
  },
  TrayActionClicked: {
    item: InboxItem,
    kind: Schema.Literals(["dismiss", "merge", "send_again"]),
  },
  ToggleRemovedText: {},
  ActionBriefFetched: { brief: Schema.String, title: Schema.String },
  ActionRecurringFetched: { text: Schema.String, cron: Schema.String },
  ResumeClicked: { item: InboxItem },
  ResumeCompleted: { id: Schema.Number, error: Schema.optional(Schema.String) },

  StopReadyChanged: { ready: Schema.Boolean },

  OpenTodoList: { repository: Schema.String, pullRequest: Schema.Number },
  CloseTodoList: {},
  CompletedStopPropagation: {},

  ClickedTaskCard: { repository: Schema.String, number: Schema.Number },
  ChatWithItemClicked: { item: InboxItem },
  CompletedOpenChat: {},

  NavigateTo: { path: Schema.String },
  CompletedNavigate: {},
  CompletedSeeChat: {},
  CompletedRequestLogin: {},
});

export type Message = typeof Message.Type;

export const OutMessage = defineMessageUnion({
  TaskOpened: { repository: Schema.String, number: Schema.Number },
});

export type OutMessage = typeof OutMessage.Type;

export const toGotComposerMessage = (message: Composer.Message): Message =>
  Message.GotComposerMessage({ message });

export const toGotAnswerComposerMessage = (message: Composer.Message): Message =>
  Message.GotAnswerComposerMessage({ message });

export const toGotSelectionMessage = (message: Selection.Message): Message =>
  Message.GotSelectionMessage({ message });

export const toGotWorkstreamSetupMessage = (message: WorkstreamSetup.Message): Message =>
  Message.GotWorkstreamSetupMessage({ message });
