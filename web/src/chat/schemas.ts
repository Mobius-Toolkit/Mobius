import { Schema } from "effect";
import { InboxEntry, PendingAction as PendingActionSchema } from "server/api/inbox";
import { Workstream as WorkstreamSchema } from "server/api/workstream-routes";
import { GetChatResponse } from "@/api/schemas.gen";

export const ChatPage = GetChatResponse.fields.data;

export const ChatMessage = ChatPage.fields.messages.value;
export const ChatInboxItem = ChatMessage.fields.inboxItems.value;
export const ChatSelection = ChatMessage.fields.selections.value;
export const InboxItem = InboxEntry;
export const PendingAction = PendingActionSchema;
export const Workstream = WorkstreamSchema;

export const ChatState = Schema.Struct({
  error: Schema.String,
  organization: Schema.String,
  pausedUntil: Schema.NullOr(Schema.String),
  repository: Schema.String,
  stoppable: Schema.Boolean,
  workstream: Schema.Number,
  writing: Schema.Boolean,
});

export const DraftInboxItemId = Schema.Union([Schema.Number, Schema.String]);
export const DraftInboxItem = Schema.Struct({ ...ChatInboxItem.fields, id: DraftInboxItemId });
export const DraftInboxItems = Schema.mutable(Schema.Array(DraftInboxItem));
export const DraftSelection = Schema.Struct({ ...ChatSelection.fields, id: Schema.String });
export const DraftSelections = Schema.mutable(Schema.Array(DraftSelection));
export const Images = Schema.mutable(Schema.Array(Schema.instanceOf(File)));
export const DraftVoice = Schema.Struct({
  state: Schema.Literals(["converting", "failed", "ready"]),
  audio: Schema.NullOr(Schema.instanceOf(Blob)),
  conversion: Schema.String,
  error: Schema.String,
  seconds: Schema.Number,
  text: Schema.String,
});
export const Draft = Schema.Struct({
  text: Schema.String,
  images: Images,
  inboxItems: DraftInboxItems,
  selections: DraftSelections,
  voice: Schema.NullOr(DraftVoice),
});
export const Queued = Schema.Struct({
  id: Schema.String,
  organization: Schema.String,
  repository: Schema.String,
  workstream: Schema.Number,
  text: Schema.String,
  images: Images,
  inboxItems: Schema.mutable(Schema.Array(ChatInboxItem)),
  selections: Schema.mutable(Schema.Array(ChatSelection)),
  voice: Schema.Boolean,
  voiceSeconds: Schema.Number,
  time: Schema.String,
});
// A record of the outbox that an older version stored has no inboxItems, no selections, no voice and no voiceSeconds.
export const StoredQueued = Schema.Struct({
  ...Queued.fields,
  inboxItems: Schema.optional(Queued.fields.inboxItems),
  selections: Schema.optional(Queued.fields.selections),
  voice: Schema.optional(Queued.fields.voice),
  voiceSeconds: Schema.optional(Queued.fields.voiceSeconds),
});
export const Waiting = Schema.Struct({ ...Queued.fields, sent: Schema.optional(Schema.Boolean) });
export const Failure = Schema.Struct({
  id: Schema.String,
  error: Schema.String,
  retryAt: Schema.Number,
});

export const VoiceState = Schema.Struct({
  recording: Schema.Boolean,
  key: Schema.String,
  startedAt: Schema.Number,
  live: Schema.String,
  notice: Schema.Struct({ key: Schema.String, text: Schema.String }),
});

export const Panel = Schema.Struct({
  type: Schema.Literals(["answer", "details"]),
  item: InboxItem,
  workstreamTitle: Schema.optional(Schema.String),
  fromTray: Schema.optional(Schema.Boolean),
});
export const TodoListTarget = Schema.Struct({
  repository: Schema.String,
  pullRequest: Schema.Number,
});
export const Selection = Schema.Record(Schema.Number, Schema.mutable(Schema.Array(Schema.Number)));
export const OtherTexts = Schema.Record(Schema.Number, Schema.String);
export const TrayRunning = Schema.Literals(["action", "dismiss", "merge"]);

export type ChatMessage = typeof ChatMessage.Type;
export type ChatInboxItem = typeof ChatInboxItem.Type;
export type InboxItem = typeof InboxItem.Type;
export type PendingAction = typeof PendingAction.Type;
export type Workstream = typeof Workstream.Type;
export type ChatState = typeof ChatState.Type;
export type DraftInboxItem = typeof DraftInboxItem.Type;
export type DraftSelection = typeof DraftSelection.Type;
export type Draft = typeof Draft.Type;
export type DraftVoice = typeof DraftVoice.Type;
export type Queued = typeof Queued.Type;
export type Waiting = typeof Waiting.Type;
export type Failure = typeof Failure.Type;
export type Panel = typeof Panel.Type;
export type TodoListTarget = typeof TodoListTarget.Type;
