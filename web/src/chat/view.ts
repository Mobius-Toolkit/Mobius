import { Effect, Queue, Stream } from "effect";
import { Mount } from "foldkit";
import type { Html, HtmlBuilder } from "foldkit/html";
import { cn } from "cn";
import { InboxItemKind } from "@/api/api.gen";
import { actionState, roleName } from "@/lib/actions";
import { briefMarkdown } from "@/lib/briefDiff";
import { diffLines } from "@/lib/diff";
import { getGetChatImageUrl } from "@/api/api.gen";
import { pausedText } from "@/lib/state";
import { clock, clockSeconds, dayClock, dayLabel, localTimes } from "@/lib/time";
import { badgeClass, renderBadge } from "@/ui/badge";
import { buttonClass } from "@/ui/button";
import {
  banIcon,
  checkCheckIcon,
  checkIcon,
  chevronRightIcon,
  circleAlertIcon,
  circleXIcon,
  clockIcon,
  messageSquareIcon,
  spinnerIcon,
  trash2Icon,
  triangleAlertIcon,
} from "@/ui/icons";
import { defineDialogMount, renderDialog } from "@/ui/dialog";
import { inputClass } from "@/ui/input";
import { defineRouterLink } from "@/ui/link";
import { beginMarkdownRender, renderMarkdown, shieldEquals } from "@/ui/markdown";
import * as Composer from "@/composer";
import { renderPanelComposer } from "./composer";
import { ChatList } from "./scroll";
import { inboxItemFields, renderAttachmentCard } from "@/ui/attachment";
import { renderSelectionPopover, selectionCardFields, Watch } from "@/ui/selection";
import { voiceCardFields } from "@/ui/voice";
import {
  Message,
  toGotComposerMessage,
  toGotSelectionMessage,
  toGotWorkstreamSetupMessage,
} from "./message";
import * as WorkstreamSetup from "@/workstreamSetup/view";
import {
  authorLabel,
  cardOwner,
  countsAsUnread,
  dialogOwner,
  draftInboxItem,
  type Failure,
  isMissingWorkstream,
  itemReference,
  type Model,
  otherOption,
  quoteLabel,
  taskOfLink,
  type TaskRef,
  todoRowOf,
  type Waiting,
} from "./model";
import { type InboxRow, inboxRows } from "@/lib/inboxRows";
import type { ChatMessage, InboxItem, PendingAction } from "./schemas";

type ActionArgument = PendingAction["arguments"][number];
type ActionLabel = ActionArgument["labels"][number];
type QuestionType = InboxItem["questions"][number];

export type H = HtmlBuilder<Message>;

function renderOwnerStatus(h: H, message: ChatMessage): Html {
  if (message.displayOnly) {
    const label = `Sent from the Inbox at ${clock(message.time)}`;
    return h.span([h.Role("img"), h.AriaLabel(label), h.Attribute("title", label)], [checkIcon(h)]);
  }
  if (message.stoppedAt) {
    const label = `Stopped, the agent did not get it, at ${clock(message.stoppedAt)}`;
    return h.span([h.Role("img"), h.AriaLabel(label), h.Attribute("title", label)], [banIcon(h)]);
  }
  if (message.cancelledAt) {
    const label = `Cancelled, sent again below, at ${clock(message.cancelledAt)}`;
    return h.span(
      [h.Role("img"), h.AriaLabel(label), h.Attribute("title", label)],
      [circleXIcon(h)],
    );
  }
  if (message.deliveredAt) {
    const label = `Delivered to the agent at ${clock(message.deliveredAt)}`;
    return h.span(
      [h.Role("img"), h.AriaLabel(label), h.Attribute("title", label)],
      [checkCheckIcon(h)],
    );
  }
  if (message.failedAt) {
    const label = `Not delivered, the agent failed, at ${clock(message.failedAt)}`;
    return h.span(
      [h.Role("img"), h.AriaLabel(label), h.Attribute("title", label), h.Class("text-destructive")],
      [triangleAlertIcon(h)],
    );
  }
  return h.span(
    [
      h.Role("img"),
      h.AriaLabel("Stored, waits for the agent"),
      h.Attribute("title", "Stored, waits for the agent"),
    ],
    [checkIcon(h)],
  );
}

function renderDaySeparator(h: H, key: string, label: string): Html {
  return h.div(
    [
      h.Key(key),
      h.Role("separator"),
      h.AriaLabel(label),
      h.Class("flex items-center gap-3 text-xs text-muted-foreground"),
    ],
    [
      h.span([h.Class("h-px grow bg-border")]),
      h.span([], [label]),
      h.span([h.Class("h-px grow bg-border")]),
    ],
  );
}

function renderSentInboxItem(
  h: H,
  item: { reference?: string; title: string; reason?: string; link?: string },
  tasks: readonly TaskRef[],
): Html {
  const task = item.link ? taskOfLink(item.link, tasks) : undefined;
  return renderAttachmentCard(h, {
    kind: "inbox-item",
    ...inboxItemFields(h, item),
    ...(task
      ? { onClick: Message.ClickedTaskCard({ repository: task.repository, number: task.number }) }
      : { href: item.link }),
  });
}

const RouterLink = defineRouterLink(Message.NavigateTo);

function renderActionSender(h: H, action: PendingAction): Html {
  const [owner, name] = action.sender ? action.sender.repository.split("/") : ["", ""];
  const senderLink = action.sender ? `/workstreams/${owner}/${name}/${action.sender.number}` : "";
  const senderText = action.sender
    ? `#${action.sender.number}${action.sender.title ? ` ${action.sender.title}` : ""}`
    : "";

  return h.span(
    [h.Class("text-muted-foreground wrap-anywhere")],
    [
      roleName[action.role] || action.role,
      action.sender
        ? h.span(
            [],
            [
              " of ",
              h.a(
                [
                  h.Attribute("href", senderLink),
                  h.Class(link),
                  h.OnMount(RouterLink({ path: senderLink })),
                ],
                [senderText],
              ),
            ],
          )
        : h.empty,
      " · ",
      clock(action.time),
    ],
  );
}

const watchOf = (h: H, owner: string) =>
  h.OnMount(Mount.mapMessage(Watch({ owner }), toGotSelectionMessage));

// The text of a part of the dialog. Its selection is a quote of that part.
function renderQuotable(h: H, part: string, content: Html): Html {
  return h.div(
    [h.Key(`quote-${part}`), h.Class("min-w-0"), watchOf(h, dialogOwner(part))],
    [content],
  );
}

function renderActionCard(
  h: H,
  message: ChatMessage,
  action: PendingAction,
  pendingItem: InboxItem | undefined,
): Html {
  const pending = action.state === "pending";
  const failed = pending && action.error !== "";
  const outcome = failed ? action.error : action.state === "done" ? action.result : "";

  return h.div(
    [
      h.Key(`message-${message.id}`),
      h.DataAttribute("message", String(message.id)),
      h.DataAttribute("action", String(action.id)),
      h.Class(
        "grid max-w-full grid-cols-[minmax(0,1fr)] gap-1 justify-self-stretch rounded-xl border bg-card px-3 py-2",
      ),
    ],
    [
      h.div([h.Class("text-xs")], [renderActionSender(h, action)]),
      h.p(
        [h.Class("line-clamp-2 wrap-anywhere"), watchOf(h, cardOwner("action", message.id))],
        [message.text],
      ),
      h.div(
        [h.Class("flex items-center gap-2")],
        [
          h.div(
            [h.Class("flex min-w-0 grow flex-wrap items-center gap-x-2 gap-y-1")],
            [
              h.span(
                [
                  h.DataAttribute("slot", "badge"),
                  h.Class(badgeClass(failed ? "destructive" : "secondary")),
                ],
                [actionState(action)],
              ),
              outcome
                ? h.span(
                    [h.Class("line-clamp-2 min-w-0 text-sm wrap-anywhere whitespace-pre-line")],
                    [outcome],
                  )
                : h.empty,
            ],
          ),
          pending
            ? pendingItem
              ? h.button(
                  [
                    h.Type("button"),
                    h.Class(buttonClass({ size: "sm" })),
                    h.OnClick(Message.OpenAnswerPanel({ item: pendingItem })),
                  ],
                  ["Answer"],
                )
              : h.empty
            : h.button(
                [
                  h.Type("button"),
                  h.Class(buttonClass({ variant: "ghost", size: "sm" })),
                  h.OnClick(
                    Message.OpenDetailsPanel({
                      item: {
                        id: 0,
                        action,
                        title: message.text,
                        questions: [],
                        time: action.time,
                        kind: InboxItemKind.approval,
                        answer: "",
                        blockingTodos: [],
                        dismissedAt: null,
                        issue: 0,
                        link: "",
                        mergeRefusal: "",
                        merging: false,
                        mergeQueuePlace: null,
                        mergeQueueSize: 0,
                        organization: "",
                        pullRequest: 0,
                        pullRequestUrl: "",
                        reason: "",
                        reportUrl: "",
                        repository: "",
                        text: "",
                        todo: null,
                        withdrawn: false,
                        workstream: 0,
                        workstreamRepository: "",
                      },
                    }),
                  ),
                ],
                ["Details"],
              ),
        ],
      ),
    ],
  );
}

function questionState(q: InboxItem) {
  if (!q.dismissedAt) return "Waits for your answer";
  if (q.answer) return "Answered";
  return q.withdrawn ? "Withdrawn" : "No answer";
}

function renderQuestionCard(
  h: H,
  message: ChatMessage,
  question: InboxItem,
  pendingItem: InboxItem | undefined,
): Html {
  const answer = question.dismissedAt ? question.answer : "";
  return h.div(
    [
      h.Key(`message-${message.id}`),
      h.DataAttribute("message", String(message.id)),
      h.DataAttribute("question", String(question.id)),
      h.Class(
        "grid max-w-full grid-cols-[minmax(0,1fr)] gap-1 justify-self-stretch rounded-xl border bg-card px-3 py-2",
      ),
    ],
    [
      h.div(
        [h.Class("text-xs text-muted-foreground")],
        [question.repository === "" ? "Coordinator" : "Lead", " · ", clock(message.time)],
      ),
      h.p([h.Class("truncate"), watchOf(h, cardOwner("question", message.id))], [message.text]),
      h.div(
        [h.Class("flex items-center gap-2")],
        [
          h.div(
            [h.Class("flex min-w-0 grow flex-wrap items-center gap-x-2 gap-y-1")],
            [
              h.span(
                [h.DataAttribute("slot", "badge"), h.Class(badgeClass("secondary"))],
                [questionState(question)],
              ),
              answer
                ? h.span(
                    [h.Class("line-clamp-2 min-w-0 text-sm wrap-anywhere whitespace-pre-line")],
                    [answer],
                  )
                : h.empty,
            ],
          ),
          !question.dismissedAt && pendingItem
            ? h.button(
                [
                  h.Type("button"),
                  h.Class(buttonClass({ size: "sm" })),
                  h.OnClick(Message.OpenAnswerPanel({ item: pendingItem })),
                ],
                ["Answer"],
              )
            : h.empty,
          answer
            ? h.button(
                [
                  h.Type("button"),
                  h.Class(buttonClass({ variant: "ghost", size: "sm" })),
                  h.OnClick(Message.OpenDetailsPanel({ item: question })),
                ],
                ["Details"],
              )
            : h.empty,
        ],
      ),
    ],
  );
}

function renderEventBody(h: H, id: number, summary: string, body: string, open: boolean): Html {
  const state = open ? "open" : "closed";
  return h.div(
    [h.DataAttribute("slot", "collapsible"), h.DataAttribute("state", state)],
    [
      h.button(
        [
          h.Type("button"),
          h.AriaExpanded(open),
          h.DataAttribute("slot", "collapsible-trigger"),
          h.DataAttribute("state", state),
          h.Class("group flex w-full min-w-0 items-start gap-1 text-left break-words"),
          h.OnClick(Message.EventToggled({ id })),
        ],
        [
          chevronRightIcon(
            h,
            cn("mt-0.5 size-4 shrink-0 transition-transform", open && "rotate-90"),
          ),
          h.span([h.Class("min-w-0")], [localTimes(summary)]),
        ],
      ),
      open
        ? h.div(
            [
              h.DataAttribute("slot", "collapsible-content"),
              h.DataAttribute("state", state),
              h.Class("pt-2"),
              h.OnMount(Mount.mapMessage(Watch({ owner: String(id) }), toGotSelectionMessage)),
            ],
            [renderMarkdown(h, body)],
          )
        : h.empty,
    ],
  );
}

type TimeOfMessage = (id: number) => string | undefined;

function renderMessage(
  h: H,
  message: ChatMessage,
  open: boolean,
  rows: InboxItem[],
  timeOf: TimeOfMessage,
  tasks: readonly TaskRef[],
): Html {
  if (message.question) {
    return renderQuestionCard(
      h,
      message,
      message.question,
      rows.find((row) => row.id === message.question?.id),
    );
  }
  if (message.action) {
    return renderActionCard(
      h,
      message,
      message.action,
      rows.find((row) => row.action?.id === message.action?.id),
    );
  }
  if (message.author === "Record") {
    return h.div(
      [
        h.Key(`message-${message.id}`),
        h.DataAttribute("message", String(message.id)),
        h.Class(
          "max-w-[85%] justify-self-end rounded-xl border border-transparent bg-secondary px-2 py-1 text-xs text-muted-foreground whitespace-pre-line wrap-anywhere",
        ),
      ],
      [message.text, " · ", clock(message.time)],
    );
  }

  const isOwner = message.author === "Owner";
  const isEvent = message.author === "Event";
  const [summary, ...rest] = message.text.split("\n");
  const body = rest.join("\n").trim();
  const cardClass = cn(
    "grid max-w-[85%] grid-cols-[minmax(0,1fr)] gap-1 rounded-xl border px-3 py-2",
    isOwner ? "justify-self-end border-transparent bg-secondary" : "justify-self-start bg-card",
    isEvent && "border-dashed bg-transparent text-muted-foreground",
  );

  return h.div(
    [
      h.Key(`message-${message.id}`),
      h.DataAttribute("message", String(message.id)),
      h.Class(cardClass),
    ],
    [
      h.div(
        [h.Class("flex items-center gap-2 text-xs text-muted-foreground")],
        [
          h.span([], [authorLabel(message)]),
          h.span([], [clock(message.time)]),
          isOwner ? renderOwnerStatus(h, message) : h.empty,
        ],
      ),
      ...(message.inboxItems || []).map((item) => renderSentInboxItem(h, item, tasks)),
      ...message.selections.map((selection) =>
        renderAttachmentCard(h, {
          kind: "selection",
          ...selectionCardFields(h, selection, timeOf(selection.messageId)),
        }),
      ),
      isEvent && body
        ? renderEventBody(h, message.id, summary, body, open)
        : message.text
          ? h.div(
              [
                h.Key(`text-${message.id}`),
                h.OnMount(
                  Mount.mapMessage(Watch({ owner: String(message.id) }), toGotSelectionMessage),
                ),
              ],
              [renderMarkdown(h, message.text)],
            )
          : h.empty,
      message.voice || message.images > 0
        ? h.div(
            [h.Class("flex flex-wrap gap-2")],
            [
              ...(message.voice
                ? [
                    renderAttachmentCard(h, {
                      kind: "voice",
                      ...voiceCardFields(h, { seconds: message.voiceSeconds, text: message.text }),
                    }),
                  ]
                : []),
              ...Array.from({ length: message.images }, (_, position) =>
                h.img([
                  h.Attribute("src", getGetChatImageUrl(message.id, position)),
                  h.Attribute("alt", `Picture ${position + 1} of message ${message.id}`),
                  h.Class("max-h-48 max-w-full rounded-lg border object-contain"),
                ]),
              ),
            ],
          )
        : h.empty,
    ],
  );
}

function renderQueuedMessage(
  h: H,
  item: Waiting,
  failure: Failure | null,
  deletable: boolean,
  timeOf: TimeOfMessage,
  tasks: readonly TaskRef[],
): Html {
  return h.div(
    [
      h.Key(`queued-${item.id}`),
      h.DataAttribute("queued", item.id),
      h.Class(
        "grid max-w-[85%] grid-cols-[minmax(0,1fr)] gap-1 justify-self-end rounded-xl border border-transparent bg-secondary px-3 py-2",
      ),
    ],
    [
      h.div(
        [h.Class("flex items-center gap-2 text-xs text-muted-foreground")],
        [
          h.span([], ["Owner"]),
          h.span([], [clock(item.time)]),
          failure
            ? h.span(
                [
                  h.Role("img"),
                  h.AriaLabel("Send failed"),
                  h.Attribute("title", "Send failed"),
                  h.Class("text-destructive"),
                ],
                [circleAlertIcon(h)],
              )
            : h.span(
                [h.Role("img"), h.AriaLabel("Not sent yet"), h.Attribute("title", "Not sent yet")],
                [clockIcon(h)],
              ),
        ],
      ),
      ...(item.inboxItems || []).map((inboxItem) => renderSentInboxItem(h, inboxItem, tasks)),
      ...item.selections.map((selection) =>
        renderAttachmentCard(h, {
          kind: "selection",
          ...selectionCardFields(h, selection, timeOf(selection.messageId)),
        }),
      ),
      item.text ? renderMarkdown(h, item.text) : h.empty,
      item.voice || item.images.length > 0
        ? h.div(
            [h.Class("flex flex-wrap gap-2")],
            [
              ...(item.voice
                ? [
                    renderAttachmentCard(h, {
                      kind: "voice",
                      ...voiceCardFields(h, { seconds: item.voiceSeconds, text: item.text }),
                    }),
                  ]
                : []),
              ...item.images.map((_, position) =>
                Composer.renderFileImage(
                  h,
                  item.images,
                  position,
                  [
                    h.Alt(`Picture ${position + 1} of an unsent message`),
                    h.Class("max-h-48 max-w-full rounded-lg border object-contain"),
                  ],
                  toGotComposerMessage,
                ),
              ),
            ],
          )
        : h.empty,
      failure
        ? h.p(
            [h.Role("alert"), h.Class("grid gap-0.5 text-xs text-destructive")],
            [
              h.span([], [failure.error]),
              h.span([], [`Next try at ${clockSeconds(failure.retryAt)}`]),
            ],
          )
        : h.empty,
      failure || deletable
        ? h.div(
            [h.Class("flex gap-2")],
            [
              failure
                ? h.button(
                    [
                      h.Type("button"),
                      h.Class(buttonClass({ variant: "outline", size: "sm" })),
                      h.OnClick(Message.RetryNowClicked()),
                    ],
                    ["Retry now"],
                  )
                : h.empty,
              deletable
                ? h.button(
                    [
                      h.Type("button"),
                      h.Class(buttonClass({ variant: "ghost", size: "icon-sm" })),
                      h.AriaLabel("Delete the message"),
                      h.Attribute("title", "Delete the message"),
                      h.OnClick(Message.DiscardQueuedClicked({ id: item.id })),
                    ],
                    [trash2Icon(h)],
                  )
                : h.empty,
            ],
          )
        : h.empty,
    ],
  );
}

const briefCutHeight = 144;

// The button of the Brief bubble shows only when the text is taller than the cut height.
const BriefLength = Mount.defineStream("BriefLength", {
  messages: [Message.BriefMeasured],
  execute: ({ element }) =>
    Stream.callback<ReturnType<typeof Message.BriefMeasured>>((queue) =>
      Effect.gen(function* () {
        const content = element.firstElementChild;
        const measure = () =>
          Queue.offerUnsafe(
            queue,
            Message.BriefMeasured({ long: (content?.clientHeight ?? 0) > briefCutHeight }),
          );
        measure();
        const observer = new ResizeObserver(measure);
        if (content) {
          observer.observe(content);
        }
        yield* Effect.addFinalizer(() => Effect.sync(() => observer.disconnect()));
      }),
    ),
});

function renderBriefBubble(h: H, model: Model): Html {
  const brief = model.brief;
  if (!brief || !model.loaded || model.older) return h.empty;

  return h.section(
    [
      h.AriaLabel("Brief"),
      h.Class(
        "grid max-w-[85%] grid-cols-[minmax(0,1fr)] gap-1 justify-self-start rounded-xl border bg-card px-3 py-2",
      ),
    ],
    [
      h.span([h.Class("text-xs text-muted-foreground")], ["Brief"]),
      h.span([h.Class("font-medium wrap-anywhere")], [brief.title]),
      h.div(
        [
          h.Class(cn("min-w-0", !model.briefOpen && "max-h-36 overflow-hidden")),
          h.OnMount(BriefLength()),
        ],
        [renderMarkdown(h, brief.brief)],
      ),
      model.briefLong
        ? h.button(
            [
              h.Type("button"),
              h.DataAttribute("slot", "button"),
              h.Class(
                buttonClass({ variant: "ghost", size: "sm", className: "justify-self-start" }),
              ),
              h.OnClick(Message.BriefToggled()),
            ],
            [model.briefOpen ? "Show less" : "Show all"],
          )
        : h.empty,
    ],
  );
}

// A button of a tray row. While the request runs, the row has no second request, and the pending button shows a spinner.
function trayButton(
  h: H,
  options: {
    label: string;
    variant?: "default" | "outline" | "ghost";
    disabled: boolean;
    pending: boolean;
    message: Message;
  },
): Html {
  return h.button(
    [
      h.Type("button"),
      h.Disabled(options.disabled || options.pending),
      h.Class(
        buttonClass({
          variant: options.variant,
          size: "sm",
          className: "disabled:pointer-events-auto",
        }),
      ),
      h.OnClick(options.message, { propagation: "Stop" }),
    ],
    [...(options.pending ? [spinnerIcon(h)] : []), options.label],
  );
}

function renderTrayButtons(h: H, row: InboxRow, model: Model, chat: Message): Html[] {
  const { item } = row;
  const running = model.trayRunning[item.id];
  const merging = model.trayMerging[item.id] ?? item.merging;
  const buttons: Html[] = [];
  if (item.kind === InboxItemKind.question || item.action) {
    buttons.push(
      h.button(
        [
          h.Type("button"),
          h.Class(buttonClass({ size: "sm" })),
          h.OnClick(Message.OpenAnswerPanel({ item }), { propagation: "Stop" }),
        ],
        ["Answer"],
      ),
    );
  }
  if (item.kind === InboxItemKind.stopped) {
    buttons.push(
      h.button(
        [
          h.Type("button"),
          h.Class(buttonClass({ size: "sm" })),
          h.OnClick(Message.OpenAnswerPanel({ item }), { propagation: "Stop" }),
        ],
        ["Resume"],
      ),
    );
  }
  if (item.kind === InboxItemKind.lost) {
    buttons.push(
      trayButton(h, {
        label: "Start again",
        disabled: running !== undefined,
        pending: running === "action",
        message: Message.ResumeClicked({ item }),
      }),
    );
  }
  if ((item.kind === InboxItemKind.question || item.kind === InboxItemKind.stopped) && item.link) {
    buttons.push(
      h.a(
        [
          h.Attribute("href", item.link),
          h.Attribute("target", "_blank"),
          h.Attribute("rel", "noreferrer"),
          h.Class(buttonClass({ variant: "outline", size: "sm" })),
          h.OnClick(Message.CompletedStopPropagation(), { propagation: "Stop" }),
        ],
        ["Open GitHub"],
      ),
    );
  }
  if (item.kind === InboxItemKind.Lead_failed) {
    buttons.push(
      trayButton(h, {
        label: "Send again",
        disabled: running !== undefined,
        pending: running === "action",
        message: Message.TrayActionClicked({ item, kind: "send_again" }),
      }),
    );
  }
  const isPullRequest = item.kind === InboxItemKind.ready_for_review;
  const isTodo = item.kind === InboxItemKind.todo;
  const isOwnerAction = item.kind === InboxItemKind.owner_action;
  if (isOwnerAction) {
    buttons.push(
      h.button(
        [
          h.Type("button"),
          h.Class(buttonClass({ size: "sm" })),
          h.OnClick(Message.OpenAnswerPanel({ item }), { propagation: "Stop" }),
        ],
        ["Done"],
      ),
    );
  }
  if (row.todos.length > 0) {
    buttons.push(
      h.button(
        [
          h.Type("button"),
          h.Class(buttonClass({ size: "sm" })),
          h.OnClick(
            Message.OpenTodoList({
              repository: item.repository,
              pullRequest: item.pullRequest,
            }),
            { propagation: "Stop" },
          ),
        ],
        [`Complete todos (${row.todos.length})`],
      ),
    );
  }
  if (isPullRequest && item.blockingTodos.length === 0) {
    const merges = running === "merge" || merging;
    buttons.push(
      trayButton(h, {
        label: merges ? "Merging" : "Merge",
        disabled: false,
        pending: merges,
        message: Message.TrayActionClicked({ item, kind: "merge" }),
      }),
    );
  }
  if ((isPullRequest || isTodo || isOwnerAction) && item.pullRequestUrl) {
    buttons.push(
      h.a(
        [
          h.Attribute("href", item.pullRequestUrl),
          h.Attribute("target", "_blank"),
          h.Attribute("rel", "noreferrer"),
          h.Class(buttonClass({ variant: "outline", size: "sm" })),
          h.OnClick(Message.CompletedStopPropagation(), { propagation: "Stop" }),
        ],
        ["Open PR"],
      ),
    );
  }
  const { reference } = itemReference(item);
  const chatLabel = reference ? `Chat about ${reference}` : "Chat";
  buttons.push(
    h.button(
      [
        h.Type("button"),
        h.AriaLabel(chatLabel),
        h.Title(chatLabel),
        h.Class(buttonClass({ variant: "outline", size: "icon-sm" })),
        h.OnClick(chat, { propagation: "Stop" }),
      ],
      [messageSquareIcon(h)],
    ),
  );
  return buttons;
}

function renderTraySideButtons(h: H, item: InboxItem, model: Model): Html[] {
  const running = model.trayRunning[item.id];
  const buttons: Html[] = [];
  if (
    item.kind !== InboxItemKind.question &&
    item.kind !== InboxItemKind.stopped &&
    item.kind !== InboxItemKind.todo &&
    !item.action
  ) {
    buttons.push(
      h.button(
        [
          h.Type("button"),
          h.Class(buttonClass({ variant: "ghost", size: "sm" })),
          h.OnClick(Message.OpenDetailsPanel({ item, fromTray: true }), { propagation: "Stop" }),
        ],
        ["Details"],
      ),
    );
  }
  if (item.kind === InboxItemKind.Lead_failed || item.kind === InboxItemKind.tool_upgrade) {
    buttons.push(
      trayButton(h, {
        label: "Dismiss",
        variant: "outline",
        disabled: running !== undefined,
        pending: running === "dismiss",
        message: Message.TrayActionClicked({ item, kind: "dismiss" }),
      }),
    );
  }
  return buttons;
}

function refusalText(model: Model, item: InboxItem) {
  const merging = model.trayMerging[item.id] ?? item.merging;
  return (
    model.trayRefusals[item.id] || (merging ? "" : item.mergeRefusal) || item.action?.error || ""
  );
}

export function trayRows(model: Model) {
  return inboxRows(
    model.trayItems.filter((item) => !item.action || item.action.state === "pending"),
  );
}

// The setup rows share one picker, so only the first row of a missing Workstream renders its dialog.
function renderMissingWorkstreamRow(h: H, item: InboxItem, model: Model): Html {
  const running = model.trayRunning[item.id];
  const first = trayRows(model).find((row) => isMissingWorkstream(row.item));
  return h.li(
    [
      h.DataAttribute("inbox-item", String(item.id)),
      h.Class("grid min-w-0 gap-2 px-4 py-2 md:px-2"),
    ],
    [
      h.div(
        [h.Class("flex min-h-8 items-center gap-4")],
        [
          h.span([h.Class("min-w-0 grow wrap-anywhere")], [item.title]),
          trayButton(h, {
            label: "Dismiss",
            variant: "outline",
            disabled: running !== undefined,
            pending: running === "dismiss",
            message: Message.TrayActionClicked({ item, kind: "dismiss" }),
          }),
        ],
      ),
      h.p([h.Class("text-sm wrap-anywhere text-muted-foreground")], [item.text]),
      h.div(
        [h.Class("-mx-4 md:mx-0")],
        [
          h.submodel({
            slotId: `workstream-setup-${item.id}`,
            model: model.workstreamSetup,
            view: WorkstreamSetup.view,
            viewInputs: {
              part: item.kind === InboxItemKind.missing_maintenance ? "maintenance" : "skills",
              picker: first?.item.id === item.id,
            },
            toParentMessage: toGotWorkstreamSetupMessage,
          }),
        ],
      ),
    ],
  );
}

// chat is the Message of the Chat button.
export function renderItemRow(h: H, row: InboxRow, model: Model, chat: Message): Html {
  const { item } = row;
  if (isMissingWorkstream(item)) {
    return renderMissingWorkstreamRow(h, item, model);
  }
  const hasTodos = row.todos.length > 0;
  const { reference, link: referenceLink } = itemReference(item);
  const refNode = reference
    ? referenceLink
      ? h.a(
          [
            h.Attribute("href", referenceLink),
            h.Attribute("target", "_blank"),
            h.Attribute("rel", "noreferrer"),
            h.Class(cn("shrink-0", link)),
            h.OnClick(Message.CompletedStopPropagation(), { propagation: "Stop" }),
          ],
          [reference],
        )
      : h.span([h.Class("shrink-0")], [reference])
    : h.empty;
  const ownerActionBadge =
    item.kind === InboxItemKind.owner_action
      ? h.span([h.DataAttribute("slot", "badge"), h.Class(badgeClass("outline"))], ["Owner action"])
      : h.empty;
  const mergeQueueBadge =
    item.mergeQueuePlace !== null
      ? renderBadge(h, "outline", `Merge queue · ${item.mergeQueuePlace} of ${item.mergeQueueSize}`)
      : h.empty;
  return h.li(
    [
      h.DataAttribute("inbox-item", String(item.id)),
      h.Class(
        cn(
          "flex min-h-11 items-center gap-4 px-4 py-2 md:px-2 flex-wrap gap-y-2 py-2",
          hasTodos && "cursor-pointer",
        ),
      ),
      ...(hasTodos
        ? [
            h.OnClick(
              Message.OpenTodoList({
                repository: item.repository,
                pullRequest: item.pullRequest,
              }),
            ),
          ]
        : []),
    ],
    [
      h.div(
        [
          h.Class(
            "flex min-w-0 grow basis-full flex-wrap items-center gap-x-2 gap-y-2 sm:flex-nowrap",
          ),
        ],
        [
          h.span(
            [
              h.Class(
                "flex min-w-0 grow basis-full flex-wrap items-baseline gap-x-2 sm:basis-0 sm:flex-nowrap",
              ),
            ],
            [
              ownerActionBadge,
              refNode,
              mergeQueueBadge,
              h.span(
                [h.Class("contents sm:flex sm:min-w-0 sm:items-baseline sm:gap-x-2")],
                [
                  h.span(
                    [
                      h.Class(
                        cn(
                          "grow basis-0 truncate sm:max-w-full sm:grow-0 sm:basis-auto",
                          item.kind === InboxItemKind.Lead_failed ? "sm:shrink" : "sm:shrink-0",
                        ),
                      ),
                    ],
                    [item.kind === InboxItemKind.todo ? "Deployment todos" : item.title],
                  ),
                  item.reason && item.kind !== InboxItemKind.todo
                    ? h.span(
                        [
                          h.Class(
                            cn(
                              "basis-full truncate text-sm text-muted-foreground sm:basis-auto",
                              item.kind === InboxItemKind.Lead_failed && "sm:shrink-0",
                            ),
                          ),
                        ],
                        [item.reason],
                      )
                    : h.empty,
                ],
              ),
            ],
          ),
          h.div(
            [h.Class("flex basis-full items-center gap-2 sm:basis-auto sm:shrink-0 sm:gap-4")],
            [
              h.div(
                [h.Class("flex flex-wrap items-center gap-2 empty:hidden")],
                renderTrayButtons(h, row, model, chat),
              ),
              h.div(
                [h.Class("ml-auto flex items-center gap-2")],
                renderTraySideButtons(h, item, model),
              ),
            ],
          ),
        ],
      ),
      refusalText(model, item)
        ? h.p(
            [h.Role("alert"), h.Class("basis-full text-sm text-destructive wrap-anywhere")],
            [refusalText(model, item)],
          )
        : h.empty,
    ],
  );
}

function renderActionTray(h: H, model: Model): Html {
  const rows = trayRows(model);
  if (rows.length === 0) return h.empty;

  return h.div(
    [
      h.Class(
        "grid grid-cols-1 gap-1 border-t py-2 group-has-[textarea:focus]/chat:pointer-coarse:hidden md:px-4",
      ),
    ],
    [
      h.h3(
        [h.Class("text-xs font-semibold tracking-wide text-muted-foreground uppercase")],
        [
          h.button(
            [
              h.Type("button"),
              h.AriaExpanded(!model.trayCollapsed),
              h.Class("group flex w-full items-center gap-1 px-4 text-left uppercase md:px-0"),
              h.OnClick(Message.TrayToggled()),
            ],
            [
              "Waits for you (",
              String(rows.length),
              ")",
              chevronRightIcon(
                h,
                `size-4 shrink-0 transition-transform ${!model.trayCollapsed ? "rotate-90" : ""}`,
              ),
            ],
          ),
        ],
      ),
      h.div(
        [
          h.DataAttribute("slot", "collapsible-content"),
          h.DataAttribute("state", model.trayCollapsed ? "closed" : "open"),
          h.Class(cn("grid gap-1", model.trayCollapsed && "hidden")),
        ],
        [
          model.trayError
            ? h.div(
                [h.Class("px-4 md:px-0")],
                [
                  h.span(
                    [
                      h.DataAttribute("slot", "badge"),
                      h.Class(badgeClass("destructive", "h-auto whitespace-normal")),
                    ],
                    [model.trayError],
                  ),
                ],
              )
            : h.empty,
          h.ul(
            [
              h.AriaLabel("Pending actions"),
              h.Class("max-h-[35svh] divide-y overflow-y-auto md:-mx-2"),
            ],
            rows.map((row) =>
              renderItemRow(
                h,
                row,
                model,
                Message.DraftInboxItemAdded({ item: draftInboxItem(row.item) }),
              ),
            ),
          ),
        ],
      ),
    ],
  );
}

function textColor(color: string): string {
  const [red, green, blue] = [0, 2, 4].map((start) => parseInt(color.slice(start, start + 2), 16));
  return (0.2126 * red + 0.7152 * green + 0.0722 * blue) / 255 > 0.453 ? "#000000" : "#ffffff";
}

function renderLabelChips(h: H, labels: readonly ActionLabel[]): Html {
  return h.div(
    [h.Class("flex flex-wrap gap-1")],
    labels.map((label) =>
      label.color
        ? h.span(
            [
              h.DataAttribute("slot", "badge"),
              h.Class(badgeClass("default", "wrap-anywhere")),
              h.Style({ background: `#${label.color}`, color: textColor(label.color) }),
            ],
            [label.name],
          )
        : h.span(
            [h.DataAttribute("slot", "badge"), h.Class(badgeClass("outline", "wrap-anywhere"))],
            [label.name],
          ),
    ),
  );
}

function renderRemovedSwitch(h: H, checked: boolean): Html {
  return h.div(
    [h.Class("flex items-center gap-2")],
    [
      h.button(
        [
          h.Type("button"),
          h.Role("switch"),
          h.AriaChecked(checked),
          h.AriaLabel("Show removed text"),
          h.Attribute("data-slot", "switch"),
          h.Attribute("data-state", checked ? "checked" : "unchecked"),
          h.Class(
            `peer group/switch relative inline-flex shrink-0 items-center rounded-full border border-transparent transition-all outline-none h-[18.4px] w-[32px] ${
              checked ? "bg-primary" : "bg-input"
            }`,
          ),
          h.OnClick(Message.ToggleRemovedText()),
        ],
        [
          h.span([
            h.Attribute("data-slot", "switch-thumb"),
            h.Class(
              `pointer-events-none block rounded-full bg-background ring-0 transition-transform size-4 ${
                checked ? "translate-x-[calc(100%-2px)]" : "translate-x-0"
              }`,
            ),
          ]),
        ],
      ),
      h.label(
        [
          h.Class("text-sm font-medium leading-none cursor-pointer"),
          h.OnClick(Message.ToggleRemovedText()),
        ],
        ["Show removed text"],
      ),
    ],
  );
}

// The value that the action replaces, or undefined when the sheet shows the argument with no diff.
function oldValueOf(model: Model, action: PendingAction, arg: ActionArgument): string | undefined {
  const pending = action.state === "pending";
  switch (`${action.tool}.${arg.name}`) {
    case "edit_workstream.brief":
      return (pending ? model.briefActionBrief : action.oldBrief) || undefined;
    case "edit_workstream.title":
      return (pending ? model.briefActionTitle : action.oldTitle) || undefined;
    case "update_recurring_task.text":
      return (pending ? model.recurringActionText : action.oldRecurringText) || undefined;
    case "update_recurring_task.cron":
      return (pending ? model.recurringActionCron : action.oldRecurringCron) || undefined;
    default:
      return undefined;
  }
}

function isHiddenArgument(action: PendingAction, arg: ActionArgument): boolean {
  switch (action.tool) {
    case "message_lead":
      return arg.name === "workstream";
    // The title of the action names the recurring task.
    case "update_recurring_task":
    case "delete_recurring_task":
      return arg.name === "id";
    default:
      return false;
  }
}

function deletedRecurringArguments(model: Model, action: PendingAction): ActionArgument[] {
  if (action.tool !== "delete_recurring_task") {
    return [];
  }
  const pending = action.state === "pending";
  return [
    { name: "text", value: pending ? model.recurringActionText : action.oldRecurringText },
    { name: "cron", value: pending ? model.recurringActionCron : action.oldRecurringCron },
  ]
    .filter((arg) => arg.value !== "")
    .map((arg) => ({ ...arg, labels: [] }));
}

function renderFullArgument(h: H, arg: ActionArgument, model: Model, action?: PendingAction): Html {
  if (arg.name === "labels") {
    return (arg.labels || []).length > 0 ? renderLabelChips(h, arg.labels) : h.empty;
  }
  const before = action ? oldValueOf(model, action, arg) : undefined;
  if (before !== undefined) {
    const marked = briefMarkdown(
      diffLines(shieldEquals(before), shieldEquals(arg.value)),
      !model.showRemovedText,
    );
    return h.div(
      [h.Class("grid min-w-0 gap-0.5")],
      [
        h.span([h.Class("text-xs text-muted-foreground")], [arg.name]),
        renderQuotable(h, arg.name, renderMarkdown(h, marked, true)),
        // One switch for the sheet, below the last diff: the cron of a recurring task follows its text.
        arg.name === "text" ? h.empty : renderRemovedSwitch(h, model.showRemovedText),
      ],
    );
  }
  const isShort = !arg.value.includes("\n") && arg.value.length <= 80;
  return h.div(
    [h.Class("grid min-w-0 gap-0.5")],
    [
      h.span([h.Class("text-xs text-muted-foreground")], [arg.name]),
      renderQuotable(
        h,
        arg.name,
        isShort ? h.span([h.Class("wrap-anywhere")], [arg.value]) : renderMarkdown(h, arg.value),
      ),
    ],
  );
}

export const PanelOpened = defineDialogMount(Message.CompletedFocusPanel);

const link = "text-primary underline-offset-4 hover:underline";

function renderOutcome(h: H, label: string, text: string): Html {
  return h.div(
    [h.Class("grid min-w-0 gap-0.5")],
    [
      h.span([h.Class("text-xs text-muted-foreground")], [label]),
      renderQuotable(
        h,
        label.toLowerCase(),
        h.span([h.Class("wrap-anywhere whitespace-pre-line")], [text]),
      ),
    ],
  );
}

const FocusOther = Mount.define("FocusOther", {
  messages: [Message.CompletedFocusOther],
  execute: ({ element }) =>
    Effect.sync(() => {
      if (element instanceof HTMLElement) {
        element.focus();
      }
      return Message.CompletedFocusOther();
    }),
});

// The options of a question as buttons, and the last option "Other" with a text field. A click selects or clears an
// option. In a single choice, a click on an option clears the other option.
function renderOptions(
  h: H,
  model: Model,
  question: QuestionType,
  index: number,
  input: boolean,
): Html {
  const selected = model.selectedOptions[index] ?? [];
  const toggle = (position: number) =>
    input
      ? [
          h.OnClick(
            Message.OptionToggled({
              questionIndex: index,
              optionIndex: position,
              multiple: question.multiple,
            }),
          ),
        ]
      : [];
  const mark = (on: boolean) =>
    h.span([
      h.AriaHidden(true),
      h.Class(
        cn(
          "mt-0.5 size-4 shrink-0 border",
          question.multiple ? "rounded-sm" : "rounded-full",
          on ? "border-primary bg-primary" : "border-input",
        ),
      ),
    ]);
  const otherOn = selected.includes(otherOption);
  return h.div(
    [h.Role("group"), h.AriaLabel(question.text), h.Class("grid gap-2")],
    [
      h.p(
        [h.Class("wrap-anywhere")],
        [
          h.span([h.Class("font-medium")], [question.text]),
          " ",
          h.span(
            [h.Class("text-sm text-muted-foreground")],
            [question.multiple ? "Select one or more." : "Select one."],
          ),
        ],
      ),
      ...question.options.map((option, position) => {
        const on = selected.includes(position);
        return h.button(
          [
            h.Key(`option-${position}`),
            h.Type("button"),
            h.Attribute("aria-pressed", String(on)),
            h.Class(
              cn(
                "flex w-full items-start gap-3 rounded-lg border p-3 text-left",
                on && "border-primary",
              ),
            ),
            ...toggle(position),
          ],
          [
            mark(on),
            h.span(
              [h.Class("grid min-w-0 gap-0.5")],
              [
                h.span([h.Class("wrap-anywhere")], [option.title]),
                option.details
                  ? h.span(
                      [h.Class("text-sm text-muted-foreground wrap-anywhere")],
                      [option.details],
                    )
                  : h.empty,
              ],
            ),
          ],
        );
      }),
      h.div(
        [
          h.Key("option-other"),
          h.Class(cn("grid gap-2 rounded-lg border p-3", otherOn && "border-primary")),
        ],
        [
          h.button(
            [
              h.Type("button"),
              h.Attribute("aria-pressed", String(otherOn)),
              h.Class("flex w-full items-start gap-3 text-left"),
              ...toggle(otherOption),
            ],
            [mark(otherOn), h.span([h.Class("wrap-anywhere")], ["Other"])],
          ),
          otherOn
            ? h.div(
                [h.Class("pl-7")],
                [
                  h.input([
                    h.Key("other-text"),
                    h.Type("text"),
                    h.AriaLabel("Other"),
                    h.Autocomplete("off"),
                    h.Value(model.otherTexts[index] ?? ""),
                    h.OnInput((text) => Message.OtherTextChanged({ questionIndex: index, text })),
                    h.OnMount(FocusOther()),
                    h.Class(inputClass()),
                  ]),
                ],
              )
            : h.empty,
        ],
      ),
    ],
  );
}

function workstreamName(model: Model, item: InboxItem) {
  if (item.workstream === 0) {
    return "Coordinator";
  }
  return (
    model.workstreams?.find(
      (workstream) =>
        workstream.repository === item.workstreamRepository &&
        workstream.number === item.workstream,
    )?.title ?? `#${item.workstream}`
  );
}

function renderPullRequestLine(h: H, item: InboxItem): Html {
  return h.p(
    [],
    [
      "Pull request: ",
      h.a(
        [
          h.Attribute("href", item.pullRequestUrl),
          h.Attribute("target", "_blank"),
          h.Attribute("rel", "noreferrer"),
          h.Class(link),
        ],
        [`PR #${item.pullRequest} ↗`],
      ),
    ],
  );
}

export function renderAnswerDialog(h: H, model: Model): Html {
  const panel = model.activePanel;
  if (!panel) return h.empty;

  const item = panel.item;
  const input = panel.type === "answer";
  const action = item.action;
  const todo = item.todo;
  if (input && action && action.state !== "pending") {
    return h.empty;
  }
  const title = item.title || item.reason;
  const fromTodoList =
    input && todoRowOf(model.trayItems, model.todoList)?.todos.some(({ id }) => id === item.id);

  const body = action
    ? h.div(
        [h.Class("grid min-w-0 content-start gap-2 overflow-y-auto px-4 pb-4")],
        [
          renderActionSender(h, action),
          ...[
            ...(action.arguments || []).filter((arg) => !isHiddenArgument(action, arg)),
            ...deletedRecurringArguments(model, action),
          ].map((arg) => renderFullArgument(h, arg, model, action)),
          ...(action.state !== "pending"
            ? [
                h.span(
                  [
                    h.DataAttribute("slot", "badge"),
                    h.Class(badgeClass("secondary", "justify-self-start")),
                  ],
                  [actionState(action)],
                ),
                action.state === "done" ? renderOutcome(h, "Result", action.result) : h.empty,
                action.message ? renderOutcome(h, "Your message", action.message) : h.empty,
              ]
            : []),
        ],
      )
    : item.kind === InboxItemKind.owner_action
      ? h.div(
          [h.Class("grid min-w-0 content-start gap-2 overflow-y-auto px-4 pb-4 wrap-anywhere")],
          [
            item.pullRequestUrl ? renderPullRequestLine(h, item) : h.empty,
            h.p([], ["Mobius starts the next round after you mark the action as done."]),
          ],
        )
      : todo
        ? h.div(
            [h.Class("grid min-w-0 content-start gap-2 overflow-y-auto px-4 pb-4 wrap-anywhere")],
            [
              h.span(
                [h.Class("text-muted-foreground")],
                [`${todo.mandatory ? "Mandatory" : "Optional"} ${todo.kind.replace("_", " ")}`],
              ),
              renderQuotable(
                h,
                "todo",
                h.div(
                  [h.Class("grid gap-2")],
                  [
                    h.p([], [`Reason: ${todo.reason}`]),
                    h.p([], [`File: ${todo.path}:${todo.line}`]),
                  ],
                ),
              ),
              renderPullRequestLine(h, item),
              h.p(
                [],
                [
                  todo.afterMerge
                    ? "Do this step after the merge. This todo does not block the merge."
                    : todo.mandatory
                      ? "This todo blocks the merge until you complete it."
                      : "This todo blocks the merge until you complete or dismiss it.",
                ],
              ),
              refusalText(model, item)
                ? h.p(
                    [h.Role("alert"), h.Class("text-sm text-destructive wrap-anywhere")],
                    [refusalText(model, item)],
                  )
                : h.empty,
            ],
          )
        : h.div(
            [h.Class("grid content-start gap-2 overflow-y-auto px-4 pb-4")],
            [
              h.span(
                [h.Class("text-muted-foreground")],
                [`${workstreamName(model, item)} · ${dayClock(item.time)}`],
              ),
              renderQuotable(h, "question", renderMarkdown(h, item.text)),
              ...item.questions.map((question, index) =>
                renderOptions(h, model, question, index, input),
              ),
              !input && item.answer ? renderOutcome(h, "Your answer", item.answer) : h.empty,
              item.reportUrl
                ? h.a(
                    [
                      h.Attribute("href", item.reportUrl),
                      h.Attribute("target", "_blank"),
                      h.Attribute("rel", "noreferrer"),
                      h.Class(link),
                    ],
                    ["Approval report"],
                  )
                : h.empty,
            ],
          );

  return renderDialog(h, {
    mount: h.OnMount(PanelOpened()),
    titleId: "answer-title",
    title,
    description:
      item.title && !action && !todo && item.kind !== InboxItemKind.owner_action ? item.reason : "",
    close: Message.ClosePanel(),
    back: fromTodoList ? Message.ClosePanel() : undefined,
    body,
    footer:
      input && model.answerComposer
        ? renderPanelComposer(
            h,
            model,
            model.answerComposer,
            item,
            (id) => model.messages.find((message) => message.id === id)?.time,
          )
        : h.empty,
  });
}

export function renderTodoListDialog(h: H, model: Model): Html {
  if (model.activePanel !== null) return h.empty;
  const row = todoRowOf(model.trayItems, model.todoList);
  if (!row) return h.empty;

  const body = h.div(
    [
      h.Class(
        "grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-1 overflow-y-auto px-4 pb-4",
      ),
    ],
    row.todos.map((todoItem) => {
      const { todo } = todoItem;
      if (!todo) return h.empty;
      return h.button(
        [
          h.Key(`todo-${todoItem.id}`),
          h.Type("button"),
          h.AriaLabel(todo.name),
          h.Class(
            "flex min-h-11 w-full items-center gap-2 rounded-lg px-2 py-2 text-left hover:bg-muted/60",
          ),
          h.OnClick(Message.OpenAnswerPanel({ item: todoItem })),
        ],
        [
          h.span([h.Class("min-w-0 grow truncate")], [todo.name]),
          todo.mandatory ? h.empty : renderBadge(h, "outline", "optional"),
          todo.afterMerge ? renderBadge(h, "outline", "after merge") : h.empty,
          chevronRightIcon(h, "size-4 shrink-0 text-muted-foreground"),
        ],
      );
    }),
  );

  return renderDialog(h, {
    mount: h.OnMount(PanelOpened()),
    titleId: "todo-list-title",
    title: `Todos of PR #${row.item.pullRequest}`,
    description: "",
    close: Message.CloseTodoList(),
    body,
    footer: h.empty,
  });
}

export function view(model: Model, h: H, tasks: readonly TaskRef[]): Html {
  beginMarkdownRender();
  const messages = model.messages;
  const timeOf: TimeOfMessage = (id) => messages.find((message) => message.id === id)?.time;
  const queue = model.queue;
  const storedIds = new Set(messages.map((m) => m.browserId));
  const pending = queue.filter((item) => !storedIds.has(item.id));
  const count = messages.length + pending.length;
  const next = pending.find((item) => !item.sent);
  const rows = trayRows(model);
  const unreadMessages = messages.filter(countsAsUnread);
  const waiting =
    model.older && model.openUnread !== null && unreadMessages.length < model.openUnread;
  const showBrief = Boolean(model.brief) && model.loaded && !model.older;
  const listReady =
    model.loaded &&
    model.queueLoaded &&
    model.openUnread !== null &&
    !waiting &&
    !(showBrief && !model.briefMeasured);
  // A failed unread read keeps openUnread null, and then the list shows with no scroll.
  const hiddenUntilScroll =
    model.loaded &&
    !model.error &&
    (!model.queueLoaded || waiting || (showBrief && !model.briefMeasured));
  const firstUnread =
    model.openUnread !== null && model.openUnread > 0
      ? (unreadMessages[Math.max(0, unreadMessages.length - model.openUnread)]?.id ?? "")
      : "";

  return h.div(
    [h.Class("flex min-h-0 min-w-0 grow flex-col")],
    [
      h.div(
        [
          h.OnMount(ChatList()),
          h.DataAttribute("ready", String(listReady)),
          h.DataAttribute("first-unread", String(firstUnread)),
          h.Class(
            cn(
              "grid min-h-0 grow grid-cols-[minmax(0,1fr)] content-start gap-3 overflow-y-auto overscroll-contain bg-muted/40 p-4",
              hiddenUntilScroll && "invisible",
            ),
          ),
        ],
        [
          model.error
            ? h.span(
                [h.DataAttribute("slot", "badge"), h.Class(badgeClass("destructive"))],
                [model.error],
              )
            : h.empty,
          renderBriefBubble(h, model),
          model.loaded && model.queueLoaded && count === 0
            ? h.p(
                [h.Class("text-center text-sm text-muted-foreground")],
                ["No messages. Write to start a chat session."],
              )
            : h.empty,
          ...messages.flatMap((msg, idx) => {
            const label = dayLabel(msg.time);
            const prevLabel = idx > 0 ? dayLabel(messages[idx - 1].time) : null;
            const items = [];
            if (idx === 0 || label !== prevLabel) {
              items.push(renderDaySeparator(h, `day-${msg.id}`, label));
            }
            items.push(
              renderMessage(
                h,
                msg,
                model.openEvents.includes(msg.id),
                rows.map((row) => row.item),
                timeOf,
                tasks,
              ),
            );
            return items;
          }),
          ...pending.flatMap((queued, idx) => {
            const label = dayLabel(queued.time);
            const prev = idx === 0 ? messages.at(-1) : pending[idx - 1];
            const prevLabel = prev ? dayLabel(prev.time) : null;
            const items = [];
            if (!prevLabel || label !== prevLabel) {
              items.push(renderDaySeparator(h, `day-queued-${queued.id}`, label));
            }
            items.push(
              renderQueuedMessage(
                h,
                queued,
                model.attempt?.id === queued.id ? model.attempt : null,
                !queued.sent && (queued !== next || model.attempt?.id === queued.id),
                timeOf,
                tasks,
              ),
            );
            return items;
          }),
          model.writing
            ? h.p(
                [h.Class("flex items-center gap-2 text-sm text-muted-foreground")],
                [
                  h.span([h.Class("size-2 animate-pulse rounded-full bg-green-600")], []),
                  model.pausedUntil
                    ? `The ${model.agent} is ${pausedText(model.pausedUntil)}.`
                    : messages.some(
                          (m) =>
                            m.author === "Owner" &&
                            !m.displayOnly &&
                            !m.deliveredAt &&
                            !m.stoppedAt &&
                            !m.cancelledAt,
                        )
                      ? `The message waits for the ${model.agent}.`
                      : `The ${model.agent} writes a reply.`,
                ],
              )
            : h.empty,
          model.failure
            ? h.span(
                [
                  h.DataAttribute("slot", "badge"),
                  h.Class(
                    badgeClass("destructive", "h-auto w-full justify-start whitespace-normal"),
                  ),
                ],
                [`The chat session failed: ${model.failure}`],
              )
            : h.empty,
        ],
      ),
      renderActionTray(h, model),
      h.submodel({
        slotId: "chat-composer",
        model: model.composer,
        view: Composer.view,
        viewInputs: {
          stoppable: model.stoppable,
          stopping: model.stopping,
          stopReady: model.stopReady,
          locked: false,
          autoFocus: true,
          selectionTime: timeOf,
          actions: null,
        },
        toParentMessage: toGotComposerMessage,
      }),
      renderTodoListDialog(h, model),
      renderAnswerDialog(h, model),
      renderSelectionPopover(h, model.selection, toGotSelectionMessage, quoteLabel(model)),
    ],
  );
}
