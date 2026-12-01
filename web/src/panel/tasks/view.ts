import { cn } from "cn";
import { Option } from "effect";
import { Mount } from "foldkit";
import type { Html, HtmlBuilder } from "foldkit/html";
import { defineView } from "foldkit/submodel";
import * as Composer from "@/composer";
import { bindingText } from "@/lib/harness";
import * as Setting from "@/setting/view";
import { renderBadge, renderStateBadge } from "@/ui/badge";
import { buttonClass, renderIconButton } from "@/ui/button";
import {
  arrowLeftIcon,
  chevronDownIcon,
  chevronRightIcon,
  folderIcon,
  messageSquareIcon,
  playIcon,
  settingsIcon,
  spinnerIcon,
  squareIcon,
} from "@/ui/icons";
import { renderMarkdown } from "@/ui/markdown";
import { linkClass } from "@/ui/page";
import { renderSelectionPopover, Watch } from "@/ui/selection";
import { renderSwitch } from "@/ui/switch";
import { Message, toGotComposerMessage, toGotSelectionMessage } from "./message";
import {
  groupByProject,
  isProject,
  openedLine,
  progressOfProjects,
  reference,
  resumes,
  rowKey,
  rowOf,
  stops,
  withoutClosed,
  withoutFolded,
  type Model,
  type Progress,
  type TaskLine,
} from "./model";

type H = HtmlBuilder<Message>;

const filterText = "No tasks match the filter.";

function startLabel(line: TaskLine) {
  if (resumes(line)) {
    return `Resume ${reference(line)}`;
  }
  return `Start ${reference(line)}${line.blockedBy.length > 0 ? " when unblocked" : ""}`;
}

function renderProject(
  h: H,
  model: Model,
  line: TaskLine,
  progress: Progress,
  hidesAllTasks: boolean,
): Html[] {
  const folded = model.folded.includes(line.url);
  const row = h.keyed("li")(
    line.url,
    [
      h.Class("flex items-center gap-1 pr-2"),
      h.Style({ paddingLeft: `${0.5 + line.depth * 1.25}rem` }),
    ],
    [
      h.button(
        [
          h.Type("button"),
          h.AriaLabel(`${folded ? "Open" : "Fold"} ${line.title}`),
          h.AriaExpanded(!folded),
          h.Class(buttonClass({ variant: "ghost", size: "icon", className: "shrink-0" })),
          h.OnClick(Message.ToggledProject({ url: line.url })),
        ],
        [folded ? chevronRightIcon(h) : chevronDownIcon(h)],
      ),
      folderIcon(h, "size-4 shrink-0 text-muted-foreground"),
      h.a(
        [
          h.Href(line.url),
          h.Attribute("target", "_blank"),
          h.Attribute("rel", "noreferrer"),
          h.Class(cn(linkClass, "min-w-0 grow py-2 font-bold wrap-anywhere")),
        ],
        [line.title],
      ),
      line.evergreen
        ? h.span([h.Class("shrink-0 text-sm text-muted-foreground")], ["evergreen"])
        : h.empty,
      h.span(
        [h.Class("shrink-0 text-sm text-muted-foreground")],
        [`${progress.done}/${progress.all}`],
      ),
    ],
  );
  if (folded || !hidesAllTasks) {
    return [row];
  }
  return [
    row,
    h.keyed("li")(
      `${line.url} filter`,
      [
        h.Class("py-2 pr-2 text-sm text-muted-foreground"),
        h.Style({ paddingLeft: `${0.5 + (line.depth + 1) * 1.25}rem` }),
      ],
      [filterText],
    ),
  ];
}

function renderEntry(h: H, model: Model, line: TaskLine): Html {
  const key = rowKey(line);
  const row = rowOf(model, key);
  const label = startLabel(line);
  const stopLabel = `Stop ${reference(line)}`;
  const chatLabel = `Chat about ${reference(line)}`;
  const settingLabel = `Implementer of ${reference(line)}`;
  const fallback = Option.isSome(model.fallback);
  return h.keyed("li")(
    key,
    [h.Class("grid gap-1")],
    [
      h.div(
        [h.Class("flex items-center gap-1")],
        [
          h.button(
            [
              h.Type("button"),
              h.OnClick(Message.ClickedTask({ line })),
              h.Style({ paddingLeft: `${0.5 + line.depth * 1.25}rem` }),
              h.Class(
                "flex min-w-0 grow flex-wrap items-center gap-x-2 gap-y-1 rounded-lg py-2 pr-2 text-left hover:bg-muted",
              ),
            ],
            [
              h.span(
                [
                  h.Class(
                    cn(
                      "min-w-0 grow wrap-anywhere",
                      line.state === "closed" && "text-muted-foreground",
                    ),
                  ),
                ],
                [`${reference(line)} ${line.title}`],
              ),
              line.implementer
                ? h.span(
                    [h.Class("w-full text-sm text-muted-foreground wrap-anywhere")],
                    [bindingText(line.implementer)],
                  )
                : h.empty,
              line.startWait
                ? h.span(
                    [h.Class("min-w-0 text-sm text-muted-foreground wrap-anywhere")],
                    [line.startWait],
                  )
                : h.empty,
              ...line.blockedBy.map((blocker) =>
                h.keyed("span")(
                  `${blocker.repository ?? ""}#${blocker.number}`,
                  [h.Class("min-w-0 text-sm text-muted-foreground wrap-anywhere")],
                  [
                    `blocked by ${blocker.repository ?? ""}#${blocker.number}${
                      blocker.workstreamTitle ? ` (Workstream "${blocker.workstreamTitle}")` : ""
                    }`,
                  ],
                ),
              ),
              renderStateBadge(h, line, "h-auto min-h-5 max-w-full py-0 whitespace-normal"),
            ],
          ),
          renderIconButton(h, {
            label: chatLabel,
            disabled: false,
            busy: false,
            icon: messageSquareIcon(h),
            click: Message.ClickedChat({ key, line }),
          }),
          line.state !== "closed" && fallback
            ? renderIconButton(h, {
                label: settingLabel,
                disabled: false,
                busy: false,
                icon: settingsIcon(h),
                click: Message.ClickedSetting({ line }),
              })
            : h.empty,
          h.div(
            [h.Class(cn("flex shrink-0 justify-end", line.state !== "closed" && "size-8"))],
            [
              (line.wait === "" && (line.state === "open" || line.state === "triage")) ||
              (resumes(line) && line.blockedBy.length === 0)
                ? renderIconButton(h, {
                    label,
                    disabled: row.starting,
                    busy: row.starting,
                    icon: playIcon(h),
                    click: Message.ClickedStart({ key, line }),
                  })
                : h.empty,
              stops(line)
                ? renderIconButton(h, {
                    label: stopLabel,
                    disabled: row.stopping,
                    busy: row.stopping,
                    icon: squareIcon(h),
                    click: Message.ClickedStop({ key, line }),
                  })
                : h.empty,
            ],
          ),
        ],
      ),
      row.error
        ? renderBadge(h, "destructive", row.error, "h-auto w-full justify-start whitespace-normal")
        : h.empty,
    ],
  );
}

function renderDetail(h: H, model: Model, line: TaskLine): Html {
  const key = rowKey(line);
  const row = rowOf(model, key);
  const body = h.div(
    [h.Class("grid grow content-start gap-3")],
    [
      h.div(
        [h.Class("flex items-center gap-2")],
        [
          h.button(
            [
              h.Type("button"),
              h.AriaLabel("Back to the tasks"),
              h.DataAttribute("slot", "button"),
              h.Class(buttonClass({ variant: "ghost", size: "sm", className: "gap-1 -ml-2" })),
              h.OnClick(Message.ClickedBack()),
            ],
            [arrowLeftIcon(h), "Tasks"],
          ),
        ],
      ),
      h.h2(
        [h.Class("text-base font-semibold wrap-anywhere")],
        [`${reference(line)} ${line.title}`],
      ),
      h.div(
        [h.Class("flex flex-wrap items-center gap-x-2 gap-y-1")],
        [
          renderStateBadge(h, line),
          line.startWait
            ? h.span([h.Class("text-sm text-muted-foreground wrap-anywhere")], [line.startWait])
            : h.empty,
          ...line.blockedBy.map((blocker) =>
            h.keyed("span")(
              `${blocker.repository ?? ""}#${blocker.number}`,
              [h.Class("text-sm text-muted-foreground wrap-anywhere")],
              [
                `blocked by ${blocker.repository ?? ""}#${blocker.number}${
                  blocker.workstreamTitle ? ` (Workstream "${blocker.workstreamTitle}")` : ""
                }`,
              ],
            ),
          ),
        ],
      ),
      Option.match(model.detail, {
        onNone: () => h.empty,
        onSome: (detail) =>
          detail.pullRequest !== null && detail.pullRequestUrl !== null
            ? h.div(
                [h.Class("text-sm")],
                [
                  h.a(
                    [
                      h.Href(detail.pullRequestUrl),
                      h.Attribute("target", "_blank"),
                      h.Attribute("rel", "noreferrer"),
                      h.Class(linkClass),
                    ],
                    [`PR #${detail.pullRequest}`],
                  ),
                ],
              )
            : h.empty,
      }),
      h.div(
        [h.Class("flex flex-wrap items-center gap-2")],
        [
          h.a(
            [
              h.Href(line.url),
              h.Attribute("target", "_blank"),
              h.Attribute("rel", "noreferrer"),
              h.Class(buttonClass({ variant: "outline", size: "sm" })),
            ],
            ["Open on GitHub"],
          ),
          h.button(
            [
              h.Type("button"),
              h.Class(buttonClass({ variant: "outline", size: "sm", className: "gap-1.5" })),
              h.OnClick(Message.ClickedChat({ key, line })),
            ],
            [messageSquareIcon(h), "Chat"],
          ),
        ],
      ),
      row.error
        ? renderBadge(h, "destructive", row.error, "h-auto w-full justify-start whitespace-normal")
        : h.empty,
      model.detailLoading ? h.div([h.Class("flex justify-center p-4")], [spinnerIcon(h)]) : h.empty,
      model.detailError
        ? renderBadge(
            h,
            "destructive",
            model.detailError,
            "h-auto w-full justify-start whitespace-normal",
          )
        : h.empty,
      Option.match(model.detail, {
        onNone: () => h.empty,
        onSome: (detail) =>
          h.div(
            [
              h.Class("border-t pt-3"),
              h.OnMount(Mount.mapMessage(Watch({ owner: "task" }), toGotSelectionMessage)),
            ],
            [renderMarkdown(h, detail.body)],
          ),
      }),
      Option.match(model.sheet, {
        onNone: () => h.empty,
        onSome: (sheet) =>
          h.submodel({
            slotId: "setting",
            model: sheet,
            view: Setting.view,
            toParentMessage: (message) => Message.GotSettingMessage({ message }),
          }),
      }),
    ],
  );
  return h.div(
    [h.Class("flex min-h-full flex-col")],
    [
      body,
      renderSelectionPopover(h, model.selection, toGotSelectionMessage, "Add to chat"),
      h.div(
        [h.Class("sticky bottom-0 -mx-2 -mb-2 bg-background pt-2")],
        [
          h.submodel({
            slotId: "task-composer",
            model: model.composer,
            view: Composer.view,
            viewInputs: {
              stoppable: false,
              stopping: false,
              stopReady: false,
              locked: false,
              autoFocus: true,
              selectionTime: () => undefined,
              actions: null,
            },
            toParentMessage: toGotComposerMessage,
          }),
        ],
      ),
    ],
  );
}

export const view = defineView<Model, Message>((model, h) => {
  const openedTask = openedLine(model);
  if (Option.isSome(openedTask)) {
    return renderDetail(h, model, openedTask.value);
  }

  const progress = Option.match(model.lines, {
    onNone: () => new Map<string, Progress>(),
    onSome: progressOfProjects,
  });
  const shown = Option.map(model.lines, (lines) =>
    withoutFolded(groupByProject(model.showClosed ? lines : withoutClosed(lines)), model.folded),
  );
  const closedId = `${model.instance}-closed-tasks`;
  return h.div(
    [h.Class("grid gap-2")],
    [
      model.error ? renderBadge(h, "destructive", model.error) : h.empty,
      h.div(
        [h.Class("flex items-center gap-2 px-2")],
        [
          renderSwitch(h, {
            id: closedId,
            checked: model.showClosed,
            disabled: false,
            toggle: Message.ToggledClosed(),
          }),
          h.label(
            [
              h.For(closedId),
              h.DataAttribute("slot", "label"),
              h.Class("flex items-center gap-2 text-sm leading-none font-medium select-none"),
            ],
            ["Show closed tasks"],
          ),
        ],
      ),
      Option.exists(shown, (lines) => lines.length === 0)
        ? h.p(
            [h.Class("px-2 text-sm text-muted-foreground")],
            [Option.exists(model.lines, (lines) => lines.length > 0) ? filterText : "No tasks."],
          )
        : h.empty,
      h.ul(
        [],
        Option.getOrElse(shown, () => []).flatMap((line, index, lines) => {
          if (!isProject(line)) {
            return [renderEntry(h, model, line)];
          }
          const projectProgress = progress.get(line.url) ?? { done: 0, all: 0 };
          const next = lines[index + 1];
          const hidesAllTasks =
            projectProgress.all > 0 && (next === undefined || next.depth <= line.depth);
          return renderProject(h, model, line, projectProgress, hidesAllTasks);
        }),
      ),
      Option.match(model.sheet, {
        onNone: () => h.empty,
        onSome: (sheet) =>
          h.submodel({
            slotId: "setting",
            model: sheet,
            view: Setting.view,
            toParentMessage: (message) => Message.GotSettingMessage({ message }),
          }),
      }),
    ],
  );
});
