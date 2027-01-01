import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { submitLogin } from "./login.js";
import {
  ask,
  askDraft,
  askStore,
  briefTitle,
  titleActionTitle,
  cardOf,
  changeRecurring,
  changeRecurringTitle,
  checksQuestion,
  createTitle,
  deleteRecurring,
  deleteRecurringTitle,
  draftQuestion,
  draftWorkstream,
  dropColumn,
  editBrief,
  idle,
  leadTitle,
  leadToLeadTitle,
  messageLeadOfTwelve,
  renameWorkstream,
  restoreBrief,
  seen,
  sendToLead,
  settle,
  stopUnknown,
  openUnknownWorkstream,
  closeUnknownWorkstream,
  storeQuestion,
  unknownTitle,
  waitText,
  withdrawDraft,
} from "./actions.js";
import { routeLongNameOfPaused } from "./agents.js";
import { answerDraftKeyOf, attachToPanel } from "./drafts.js";
import { waitForEvergreen } from "./evergreen.js";
import {
  checkupRoute,
  missingMaintenanceItem,
  missingSkillsItem,
  noIssueRepositoryCheckup,
  noSkillRepositoryCheckup,
  setupCheckup,
} from "./missing-workstreams.js";
import { addMcpServer, deleteMcpServers, selectMcpServers } from "./mcp-servers.js";
import { png } from "./images.js";
import { briefOf, showBrief, routeBrief, selectText } from "./selection.js";
import { retryFailure, retryUpgrade, routeUpgrade, upgradeRoute } from "./upgrade.js";
import { longTaskTitle, routeLongTask, tasksUrl } from "./long-task.js";
import { countSamples, fakeMicrophone } from "./microphone.js";
import { lines, turnAllOn, turnOff } from "./switches.js";
import {
  boardTasks,
  closedProjectTitle,
  mergeQueueHeadTask,
  mergeQueueTask,
  mergeQueueThirdTask,
  mergingTask,
  ownerActionTask,
  pausedTask,
  refusedTask,
  routeClosedProject,
  routeTasks,
  tasksRoute,
} from "./tasks.js";
import {
  inboxRoute,
  coordinatorActionItem,
  coordinatorFailedItem,
  coordinatorQuestion,
  leadActionItem,
  longTitle,
  longTitleItem,
  longWordQuestionItem,
  longWordTitle,
  routeInboxItems,
  ownerActionItem,
  stoppedItems,
  todoItems,
} from "./stops.js";

const viewports = {
  desktop: { width: 1280, height: 800 },
  phone: { width: 390, height: 844 },
};

// A step that waits for a state that no locator shows.
type Wait = (page: Page) => Promise<void>;

// The tray of the real Inbox item can show after the first scroll of the list, and it makes the list shorter.
const chatTray: Wait = (page) =>
  expect(
    page.locator("button[aria-expanded]", { hasText: /Waits for you \(\d+\)/ }).first(),
  ).toBeAttached();

const chatEnd: Wait = (page) =>
  expect
    .poll(() =>
      page.evaluate(`(async () => {
        const list = document.querySelector('main [data-ready]')
        if (!(list instanceof HTMLElement) || list.dataset.ready !== 'true') return Infinity
        list.scrollTop = list.scrollHeight
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        return list.scrollHeight - list.scrollTop - list.clientHeight
      })()`),
    )
    .toBeLessThanOrEqual(1);

const show = (page: Page, step: Locator | Wait) =>
  typeof step === "function" ? step(page) : expect(step).toBeVisible();

// Writes screenshots/<name>-desktop.png and screenshots/<name>-phone.png.
// The phone image comes from a browser with a coarse pointer, as on a real phone.
async function screenshot(
  page: Page,
  name: string,
  path: string,
  ready: (device: string) => (Locator | Wait)[] | Locator,
  open?: (device: string) => Promise<void>,
  close?: () => Promise<void>,
) {
  const session = await page.context().newCDPSession(page);
  for (const [device, size] of Object.entries(viewports)) {
    await session.send("Emulation.setTouchEmulationEnabled", { enabled: device === "phone" });
    await page.setViewportSize(size);
    await page.goto(path);
    await open?.(device);
    for (const step of [ready(device)].flat()) {
      await show(page, step);
    }
    await page.screenshot({
      path: `screenshots/${name}-${device}.png`,
      animations: "disabled",
    });
    await close?.();
  }
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: false });
  await session.detach();
}

const trayToggle = (page: Page, count: number, expanded: boolean) =>
  page.getByRole("button", { name: `Waits for you (${count})`, expanded });

// The desktop image and the phone image share the browser storage, so each step sets the choice before it opens the page.
const setTray = (page: Page, choice: "collapsed" | "expanded") =>
  page.evaluate((value) => localStorage.setItem("tray", value), choice);

const checkupOf = (overrides: Record<string, unknown>) => async (route: Route) => {
  const response = await route.fetch();
  const body = (await response.json()) as { data: Record<string, unknown> };
  await route.fulfill({ response, json: { data: { ...body.data, ...overrides } } });
};

const isCheckup = (url: URL) =>
  url.pathname === "/api/checkup" && url.searchParams.get("organization") === "plants";

const fixedTime = new Date("2026-10-15T12:00:00Z");

const noticeOf = (page: Page, text: string) => page.getByRole("status").filter({ hasText: text });

// The page clock stops 0.5 s after the fixed time, so the notice stays open for the screenshot. The close step lets the
// clock run again and sets the fixed time of the test again.
const holdNotice = async (page: Page, notice: Locator) => {
  await expect(notice).toBeVisible();
  await page.clock.pauseAt(new Date(fixedTime.getTime() + 500));
};

const releaseNotice = async (page: Page) => {
  await page.clock.resume();
  await page.clock.setFixedTime(fixedTime);
};

// A notice closes 4 s after it opens. The clock jumps past it, so that the screenshot shows no notice.
const skipNotice = async (page: Page, notice: Locator) => {
  await expect(notice).toBeVisible();
  await page.clock.fastForward(5000);
  await expect(notice).toBeHidden();
};

// The chat scrolls to its end by itself, and the end is the only stable scroll. The first scroll of the list comes
// when it is ready, and it can go to the first unread message, so the end comes after it.
const showChatEnd = (page: Page) =>
  expect
    .poll(() =>
      page
        .locator("[data-message]")
        .last()
        .evaluate((el) => {
          const list = el.parentElement;
          if (!list || list.dataset.ready !== "true") {
            return false;
          }
          list.scrollTop = list.scrollHeight;
          return list.scrollHeight - list.scrollTop - list.clientHeight < 1;
        }),
    )
    .toBe(true);

// Sets the queue reason and the wait kind of the live Implementer session of #41.
const setQueueReason = async (page: Page, reason: string, wait: string) => {
  const response = await page.request.put(
    `/e2e/agents/41/queue-reason?reason=${encodeURIComponent(reason)}&wait=${wait}`,
  );
  expect(response.ok()).toBe(true);
};

// The engine adds a record with the real time to the chat for each action of the Owner.
const fixRecordTimes = async (page: Page) => {
  expect((await page.request.post("/e2e/approvals/times/fix")).ok()).toBe(true);
};

const deleteRecords = async (page: Page, repository: string, workstream: number, text: string) => {
  const query = new URLSearchParams({ repository, workstream: String(workstream), text });
  expect((await page.request.delete(`/e2e/records?${query}`)).ok()).toBe(true);
};

// The sheet reads the Harness choices after it opens, and Save waits for them.
const settingSheetReady = (sheet: Locator) =>
  expect(sheet.getByRole("button", { name: "Save" })).toBeEnabled();

const queueReasons = [
  "runs .mobius/check",
  "waits for a check slot",
  "waits for a low load",
  /^paused until Sep 28, 12:00\sPM$/,
  "no free Implementer slot (2/2)",
];

// The log shows its entries before its stream opens, so the screenshot waits for the end of Connecting….
const logConnected = async (page: Page) => {
  await expect(
    page.getByText("The plan prices are in cents now.").filter({ visible: true }),
  ).toBeVisible();
  await expect(page.getByText("Connecting…").filter({ visible: true })).toBeHidden();
};

const decide = async (page: Page, panel: Locator, decision: "approve" | "reject") => {
  const answered = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new RegExp(`/api/actions/\\d+/${decision}$`).test(response.url()),
  );
  await panel.getByRole("button", { name: decision === "approve" ? "Approve" : "Reject" }).click();
  expect((await answered).ok()).toBe(true);
  expect((await page.request.post("/e2e/approvals/times/fix")).ok()).toBe(true);
};

// The tests have no DOM types, so the check is a script.
const storedDrafts = `new Promise((resolve) => {
  const open = indexedDB.open("mobius");
  open.onsuccess = () => {
    const count = open.result.transaction("drafts").objectStore("drafts").count();
    count.onsuccess = () => resolve(count.result);
  };
})`;

const clearDrafts = `new Promise((resolve) => {
  const open = indexedDB.open("mobius");
  open.onsuccess = () => {
    const transaction = open.result.transaction("drafts", "readwrite");
    transaction.objectStore("drafts").clear();
    transaction.oncomplete = () => resolve(undefined);
  };
})`;

// The audio of a recording has no fixed length, so the screens of a voice card with a duration start from a stored
// card or a stored message.
const spokenText =
  "Show the prices of the roses first. Then the tulips and the lilies, and then the Lead creates the task issues for the plan.";

const voiceDraft = (state: "ready" | "converting") => `new Promise((resolve) => {
  const open = indexedDB.open("mobius");
  open.onsuccess = () => {
    const transaction = open.result.transaction("drafts", "readwrite");
    transaction.objectStore("drafts").put({
      key: "chatDraft:owner/owner/shop/12",
      text: ${JSON.stringify(state === "ready" ? spokenText : "")},
      images: [],
      inboxItems: [],
      selections: [],
      voice: {
        state: "${state}",
        audio: ${state === "ready" ? "null" : 'new Blob(["audio"])'},
        conversion: ${state === "ready" ? '""' : '"c2"'},
        error: "",
        seconds: 12,
        text: ${JSON.stringify(state === "ready" ? spokenText : "")},
      },
    });
    transaction.oncomplete = () => resolve(undefined);
  };
})`;

const queuedVoiceMessage = `new Promise((resolve) => {
  const open = indexedDB.open("mobius");
  open.onsuccess = () => {
    const transaction = open.result.transaction("outbox", "readwrite");
    transaction.objectStore("outbox").put({
      id: "voice-queued",
      organization: "owner",
      repository: "owner/shop",
      workstream: 12,
      text: ${JSON.stringify(spokenText)},
      images: [],
      inboxItems: [],
      selections: [],
      voice: true,
      voiceSeconds: 12,
      time: "2026-10-15T12:00:00.000Z",
      chat: ["owner", "owner/shop", 12],
    });
    transaction.oncomplete = () => resolve(undefined);
  };
})`;

const removeQueuedVoiceMessage = `new Promise((resolve) => {
  const open = indexedDB.open("mobius");
  open.onsuccess = () => {
    const transaction = open.result.transaction("outbox", "readwrite");
    transaction.objectStore("outbox").delete("voice-queued");
    transaction.oncomplete = () => resolve(undefined);
  };
})`;

const removedText = (scope: Locator) => scope.locator("del");
const removedSwitch = (scope: Locator) => scope.getByRole("switch", { name: "Show removed text" });
const addedText = (scope: Locator) => scope.locator("ins");

const wide = (selector: string) =>
  `(document.querySelector('${selector}')?.scrollWidth ?? 0) > (document.querySelector('${selector}')?.clientWidth ?? 0)`;

const pending = (id: string) => ({
  json: { data: { id, state: "converting", text: "", error: "" } },
});
const converted = (route: Route) =>
  route.fulfill({
    json: {
      data: {
        id: "c1",
        state: "done",
        text: "Show the prices of the roses first.",
        error: "",
      },
    },
  });

test("screenshots", async ({ page }) => {
  test.setTimeout(600_000);
  const main = page.getByRole("main");
  const voiceCard = main.getByRole("group", { name: "Voice recording" });
  // The day separator shows the year of a message that is not in the current year.
  await page.clock.setFixedTime(fixedTime);
  await page.addInitScript(fakeMicrophone);
  await page.addInitScript(countSamples);

  await screenshot(page, "login", "/github", () => page.getByLabel("Access password"));
  await submitLogin(page);
  await screenshot(page, "github-connect", "/github", () => page.getByLabel("App name"));

  const createApp = async (account: string, slug: string) => {
    await page.getByLabel("Account or organization").fill(account);
    await page.getByLabel("App name").fill(`Mobius ${account}`);
    await page.getByRole("button", { name: "Create the App" }).click();
    await expect(page.getByText(`Install ${slug} on your repositories`)).toBeVisible();
  };
  await createApp("owner", "mobius-test");
  const release = page.getByText("v0.1.4").filter({ visible: true }).first();
  // The server adds the repositories after the second App, so Mobius knows no organization.
  await screenshot(page, "chat-no-organization", "/chat", (device) => [
    device === "desktop" ? release : page.getByLabel("Upgrade available"),
    main.getByText("Mobius reads the repositories from GitHub."),
  ]);
  await page.setViewportSize(viewports.desktop);
  await page.goto("/github");
  await createApp("plants", "mobius-second");
  // The organization switch shows when the poll has the repositories of both Apps.
  await expect(async () => {
    await page.reload();
    await expect(page.getByRole("button", { name: "owner" })).toBeVisible({
      timeout: 1000,
    });
  }).toPass();

  await page.goto("/");
  await expect(page).toHaveURL("/chat");
  // The side bar of a desktop and the Settings page of a phone have the same upgrade controls, and only one of them shows.
  const shown = (name: string) => page.getByRole("button", { name }).filter({ visible: true });
  const drain = page.getByText("Upgrade waits for 2 agents or upgrades").filter({ visible: true });
  // The server starts the drain after the chats of the fake agents end.
  await expect(drain).toBeVisible({ timeout: 60_000 });
  await waitForEvergreen(page);
  // The frame shows its data after the live connection opens. Only the side bar of a desktop shows the Workstreams.
  // A phone shows the upgrade controls only on the Settings page, and the organization switch only on the Workstreams
  // and Inbox pages.
  const frame = (
    device: string,
    upgrade: Locator,
    phone: { upgrade?: boolean; organizations?: boolean } = {},
    inboxCount = "1",
  ) => {
    const desktop = device === "desktop";
    return [
      ...(desktop || phone.upgrade ? [upgrade] : []),
      // The Settings page shows the voice language after it reads it.
      ...(phone.upgrade
        ? [page.locator('main a[href="/settings/voice"]').getByText("English")]
        : []),
      ...(desktop ? [] : [page.getByLabel("Upgrade available")]),
      ...(desktop || phone.organizations
        ? [page.getByLabel("Work in another organization").filter({ visible: true })]
        : []),
      page
        .locator('nav a[href="/inbox"]')
        .filter({ visible: true })
        .getByText(inboxCount, { exact: true }),
      page.getByText(/^antigravity paused until Sep 28, 12:00\sPM$/),
      ...(desktop
        ? [
            page.locator("nav").first().getByText("needs you"),
            page.locator("nav").first().getByText("Early renewals"),
          ]
        : []),
    ];
  };
  // Each test that opens the Coordinator chat of owner marks its messages as seen. Thus the screenshots get a fixed count.
  await page.route("/api/unread", async (route) => {
    const response = await route.fetch();
    const { data } = (await response.json()) as { data: { organization: string }[] };
    const others = data.filter((chat) => chat.organization !== "owner");
    await route.fulfill({
      json: {
        data: [...others, { organization: "owner", repository: "", workstream: 0, count: 1 }],
      },
    });
  });
  await page.route("/api/chat/seen", (route) => route.fulfill({ status: 204 }));
  const chatCount = page
    .locator("nav a[href='/chat']")
    .filter({ visible: true })
    .getByText("1", { exact: true });
  const workstreamsReady = (device: string) => [
    chatCount,
    ...frame(device, drain, { organizations: true }),
    main.getByRole("heading", { name: "Evergreen" }),
    main.getByText("Seasonal prices"),
    main.getByText("Waits for GitHub", { exact: true }),
    main.getByRole("img", { name: "Autopilot: Start tasks" }),
    main.getByRole("img", { name: "Agent running" }),
    main.getByRole("img", { name: "Ready to merge" }),
    main.getByText("done"),
    main.getByText("needs you"),
  ];
  // The route gives two Workstreams the merge levels. The step after the "workstreams" screenshot removes it.
  const levelsRoute = "**/api/workstreams";
  await page.route(levelsRoute, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      data: { repository: string; number: number; autopilot: string }[];
    };
    for (const workstream of body.data) {
      if (workstream.repository === "owner/shop" && workstream.number === 12) {
        workstream.autopilot = "merge";
      }
      if (workstream.repository === "owner/shop" && workstream.number === 13) {
        workstream.autopilot = "start_and_merge";
      }
    }
    await route.fulfill({ response, json: body });
  });
  await screenshot(page, "workstreams", "/workstreams", (device) => [
    ...workstreamsReady(device),
    main.getByRole("img", { name: "Autopilot: Merge only" }),
    main.getByRole("img", { name: "Autopilot: Start and merge" }),
  ]);
  await page.unroute(levelsRoute);
  const unavailableRoute = "**/api/workstreams";
  await page.route(unavailableRoute, (route) =>
    route.fulfill({
      status: 502,
      contentType: "text/html",
      body: "<html><body>Bad Gateway</body></html>",
    }),
  );
  await screenshot(page, "workstreams-unavailable", "/workstreams", (device) => [
    chatCount,
    ...(device === "desktop" ? [drain] : [page.getByLabel("Upgrade available")]),
    page.getByLabel("Work in another organization").filter({ visible: true }),
    page.getByText(/^antigravity paused until Sep 28, 12:00\sPM$/),
    main.getByText("The server is not available (502)."),
  ]);
  await page.unroute(unavailableRoute);
  await routeTasks(page, boardTasks);
  await screenshot(
    page,
    "tasks",
    "/tasks",
    (device) => [
      chatCount,
      ...frame(device, drain, { organizations: true }),
      main.getByRole("region", { name: "Queued" }).getByText("Add a retry to the order sync"),
      main.getByRole("link", { name: "PR #44" }),
      main.getByText("fix 5 · review 4"),
      main.getByRole("region", { name: "Working" }),
    ],
    async () => {
      const working = main.getByRole("region", { name: "Working" });
      await expect(working.getByText("fix 5 · review 4")).toBeAttached();
      await working.evaluate((el) => el.scrollIntoView({ block: "nearest", inline: "start" }));
    },
  );
  await page.unroute(tasksRoute);
  await routeTasks(page, [...boardTasks, ownerActionTask]);
  await screenshot(
    page,
    "tasks-owner-action",
    "/tasks",
    (device) => [
      chatCount,
      ...frame(device, drain, { organizations: true }),
      main.getByRole("region", { name: "Needs you" }).getByText("Deploy the plan page"),
      main.getByRole("region", { name: "Needs you" }).getByText("owner_action", { exact: true }),
    ],
    async () => {
      const needsYou = main.getByRole("region", { name: "Needs you" });
      await expect(needsYou.getByText("owner_action", { exact: true })).toBeAttached();
      await needsYou.evaluate((el) => el.scrollIntoView({ block: "nearest", inline: "start" }));
    },
  );
  await page.unroute(tasksRoute);
  await routeTasks(page, [...boardTasks, pausedTask]);
  await screenshot(
    page,
    "tasks-paused",
    "/tasks",
    (device) => [
      chatCount,
      ...frame(device, drain, { organizations: true }),
      main.getByRole("region", { name: "Working" }).getByText(/^paused until Sep 28, 12:00\sPM$/),
    ],
    async () => {
      const working = main.getByRole("region", { name: "Working" });
      await expect(working.getByText(/^paused until Sep 28, 12:00\sPM$/)).toBeAttached();
      await working.evaluate((el) => el.scrollIntoView({ block: "nearest", inline: "start" }));
    },
  );
  await page.unroute(tasksRoute);
  await routeTasks(page, [...boardTasks, mergingTask, refusedTask]);
  await screenshot(
    page,
    "tasks-merging",
    "/tasks",
    (device) => [
      chatCount,
      ...frame(device, drain, { organizations: true }),
      main.getByRole("region", { name: "Ready to merge" }).getByText("approved", { exact: true }),
      main.getByText("Required status check is expected."),
    ],
    async () => {
      const ready = main.getByRole("region", { name: "Ready to merge" });
      await expect(ready.getByText("approved", { exact: true })).toBeAttached();
      await expect(main.getByText("Required status check is expected.")).toBeAttached();
      await ready.evaluate((el) => el.scrollIntoView({ block: "nearest", inline: "start" }));
    },
  );
  await page.unroute(tasksRoute);
  await routeTasks(page, [...boardTasks, mergeQueueHeadTask]);
  await screenshot(
    page,
    "tasks-merge-queue-waiting",
    "/tasks",
    (device) => [
      chatCount,
      ...frame(device, drain, { organizations: true }),
      main.getByRole("region", { name: "Waiting" }).getByText("Merges next · 1 of 4"),
    ],
    async () => {
      const waiting = main.getByRole("region", { name: "Waiting" });
      await expect(waiting.getByText("Merges next · 1 of 4")).toBeAttached();
      await waiting.evaluate((el) => el.scrollIntoView({ block: "nearest", inline: "start" }));
    },
  );
  await page.unroute(tasksRoute);
  await routeTasks(page, [...boardTasks, mergeQueueThirdTask, mergeQueueTask]);
  await screenshot(
    page,
    "tasks-merge-queue",
    "/tasks",
    (device) => [
      chatCount,
      ...frame(device, drain, { organizations: true }),
      main.getByRole("region", { name: "Ready to merge" }).getByText("Merge queue · 2 of 4"),
    ],
    async () => {
      const ready = main.getByRole("region", { name: "Ready to merge" });
      await expect(ready.getByText("Merge queue · 2 of 4")).toBeAttached();
      await ready.evaluate((el) => el.scrollIntoView({ block: "nearest", inline: "start" }));
    },
  );
  await page.unroute(tasksRoute);
  // The open menu hides the other elements from the accessibility tree, so the open step waits for them.
  await screenshot(
    page,
    "organization-menu",
    "/workstreams",
    () => page.getByRole("menuitemradio", { name: "plants" }),
    async (device) => {
      for (const locator of workstreamsReady(device)) {
        await expect(locator).toBeVisible();
      }
      await shown("owner").click();
    },
    () => page.keyboard.press("Escape"),
  );
  // The answer 502 is not an event stream, so the page shows Connecting… and tries again each 3 s.
  await screenshot(
    page,
    "connecting",
    "/workstreams",
    (device) => [
      ...workstreamsReady(device),
      page.getByRole("status").filter({ hasText: "Connecting…" }),
    ],
    async (device) => {
      for (const locator of workstreamsReady(device)) {
        await expect(locator).toBeVisible();
      }
      await page.route("/api/events", (route) => route.fulfill({ status: 502 }));
      await page.evaluate("window.dispatchEvent(new Event('online'))");
    },
    () => page.unroute("/api/events"),
  );
  // The server gives one Inbox item to the chat of owner/shop#12. The route adds the stopped issues #41 and #42.
  await routeInboxItems(page, stoppedItems);
  const trayRow = main
    .getByRole("listitem")
    .filter({ hasText: "Add plan model" })
    .filter({ hasText: "The agent asked a question" });
  const autopilotOff = page
    .getByRole("button", { name: "Autopilot: Off" })
    .filter({ visible: true });
  const chatReady = (device: string) => [
    ...frame(device, drain, {}, "3"),
    main.getByText("#42 and #45 wait for your decision."),
    trayRow,
    main.getByRole("button", { name: "Answer" }).first(),
    autopilotOff,
    ...(device === "desktop"
      ? [page.getByRole("complementary").getByText("#45 Pick the plan limits")]
      : []),
  ];
  // A phone hides the tray while the message field has the focus.
  const typingReady = (device: string) =>
    chatReady(device).filter((locator) => device === "desktop" || locator !== trayRow);
  await screenshot(page, "chat", "/workstreams/owner/shop/12", (device) => [
    ...chatReady(device),
    chatEnd,
  ]);
  await page.route("**/api/inbox/201/answer", (route) =>
    route.fulfill({
      json: {
        data: { url: "https://github.com/owner/shop/issues/41#issuecomment-1" },
        record: 'You answered "Add plan model".',
      },
    }),
  );
  const answered = noticeOf(page, 'You answered "Add plan model".');
  await screenshot(
    page,
    "notice-answer",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain, {}, "2"),
      main.getByText("#42 and #45 wait for your decision."),
      page.getByRole("button", { name: "Autopilot: Off" }).filter({ visible: true }),
      answered,
    ],
    async (device) => {
      for (const locator of chatReady(device)) {
        await expect(locator).toBeVisible();
      }
      await chatEnd(page);
      await trayRow.getByRole("button", { name: "Resume", exact: true }).click();
      await page
        .getByRole("dialog")
        .getByRole("textbox", { name: "Note" })
        .fill("Add the model first.");
      await page.getByRole("dialog").getByRole("button", { name: "Resume" }).click();
      await expect(page.getByRole("dialog")).toBeHidden();
      await holdNotice(page, answered);
    },
    () => releaseNotice(page),
  );
  await page.unroute("**/api/inbox/201/answer");
  const briefBubble = main.getByRole("region", { name: "Brief" });
  // The Inbox of the organization plants has no item, so the frame has no Inbox count.
  const briefFrame = (device: string, workstream: number) =>
    device === "desktop"
      ? [
          drain,
          page.getByLabel("Work in another organization"),
          page.locator(`nav a[href="/workstreams/plants/garden/${workstream}"]`),
        ]
      : [page.getByLabel("Upgrade available")];
  await screenshot(page, "chat-brief-empty", "/workstreams/plants/garden/18", (device) => [
    ...briefFrame(device, 18),
    briefBubble.getByText("Cut the old canes in March."),
    main.getByText("No messages. Write to start a chat session."),
  ]);
  const records = ["You started #1127.", "You set the Autopilot level to Start tasks."];
  await screenshot(
    page,
    "chat-records",
    "/workstreams/plants/garden/12",
    (device) => [
      ...briefFrame(device, 12),
      main.getByText("Which roses sell best?"),
      ...records.map((text) => main.locator("[data-message]", { hasText: text })),
    ],
    async () => {
      await expect(main.locator("[data-message]", { hasText: records[1] })).toBeVisible();
      await showChatEnd(page);
    },
  );
  // The chat of plants/garden#12 sets the organization plants, and /chat shows the Coordinator chat of plants.
  const dismissRecord = main.locator("[data-message]", { hasText: 'You dismissed "Which unit?".' });
  await screenshot(
    page,
    "coordinator-records",
    "/chat",
    () => [main.getByText("Start a Workstream for gift cards."), dismissRecord],
    async () => {
      await expect(dismissRecord).toBeVisible();
      await showChatEnd(page);
    },
  );
  // The changelog turn of the Coordinator chat of plants left one tell_owner message. The Changelog message and the
  // reply of that turn are not in the chat. The messages are in the chat only for this screenshot.
  const changelogMessage = main.locator("[data-message]", {
    hasText: "Release v0.1.4 makes the usage flag of the tests unnecessary.",
  });
  expect((await page.request.post("/e2e/changelog-turn")).ok()).toBe(true);
  expect((await page.request.post("/e2e/approvals/times/fix")).ok()).toBe(true);
  try {
    await screenshot(
      page,
      "coordinator-changelog",
      "/chat",
      () => [changelogMessage.getByText("Coordinator", { exact: true }), dismissRecord],
      async () => {
        await expect(changelogMessage).toBeVisible();
        await expect(main.getByText("Changelog")).toHaveCount(0);
        await showChatEnd(page);
      },
    );
  } finally {
    expect((await page.request.delete("/e2e/changelog-turn")).ok()).toBe(true);
  }
  // The chat of plants/garden#60 has 50 messages in pages of 20. The scroll to the top loads the first page, and the
  // Brief shows above its first message. The chat is at that top again after the Brief shows.
  const scrollBriefTop = () =>
    page.evaluate(`(() => {
      const list = document.querySelector('[data-message]')?.parentElement
      if (!list) {
        return false
      }
      list.scrollTop = 0
      return list.scrollTop === 0 && list.querySelector('section[aria-label="Brief"]') !== null
    })()`);
  await screenshot(
    page,
    "chat-brief-top",
    "/workstreams/plants/garden/60",
    (device) => [
      ...briefFrame(device, 60),
      briefBubble.getByText("Sort the seeds by month."),
      main.getByText("Seed note 1.", { exact: false }).first(),
    ],
    async () => {
      await expect.poll(scrollBriefTop).toBe(true);
    },
  );
  await screenshot(
    page,
    "chat-brief-all",
    "/workstreams/plants/garden/19",
    (device) => [
      ...briefFrame(device, 19),
      briefBubble.getByRole("button", { name: "Show less" }),
      briefBubble.getByText("The roses have no bark at their stems."),
    ],
    async () => {
      await briefBubble.getByRole("button", { name: "Show all" }).click();
    },
  );
  await screenshot(
    page,
    "chat-brief-sheet",
    "/workstreams/plants/garden/19",
    (device) => [...briefFrame(device, 19), briefOf(page).getByText("Put bark on the beds.")],
    () => showBrief(page).then(() => undefined),
  );
  await screenshot(page, "chat-phone-top-bar", "/workstreams/plants/garden/18", (device) => [
    ...briefFrame(device, 18),
    page.getByRole("button", { name: "Brief" }).filter({ visible: true }),
    ...(device === "phone" ? [page.getByRole("button", { name: "Tasks", exact: true })] : []),
  ]);
  // The Brief has its own dialog, so the panel has no tab Brief.
  await screenshot(
    page,
    "chat-panel-sheet",
    "/workstreams/plants/garden/19",
    (device) => [
      ...briefFrame(device, 19),
      page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }),
      page.getByRole("tab", { name: "Recurring" }).filter({ visible: true }),
    ],
    async (device) => {
      if (device === "phone") {
        await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
      }
      await expect(page.getByRole("tab", { name: "Brief" })).toHaveCount(0);
    },
  );
  // The nav shows the Workstream rows before it reads the "needs you" list and the unread counts, the organization dot
  // comes from the counts of the other organizations, and the pause banner comes from its own read, so wait for each
  // element of the final state.
  const navRow = (number: number) =>
    page.locator(`nav a[href="/workstreams/plants/garden/${number}"]`);
  const needsYou = (number: number) => navRow(number).getByText("needs you", { exact: true });
  const unreadOf = (number: number, count: number) =>
    navRow(number).getByText(`${count}`, { exact: true });
  await screenshot(page, "chat-brief-button", "/workstreams/plants/garden/18", (device) =>
    device === "desktop"
      ? [
          page.getByRole("button", { name: "Brief" }).filter({ visible: true }),
          ...[30, 20, 19].map(needsYou),
          chatCount,
          unreadOf(60, 35),
          ...[17, 16, 15, 14].map((number) => unreadOf(number, 7)),
          page.getByLabel("Work in another organization").filter({ visible: true }),
          page.getByText(/^antigravity paused until Sep 28, 12:00\sPM$/),
        ]
      : [
          page.getByRole("banner").getByRole("heading", { name: "Prune the roses" }),
          briefBubble,
          main.getByText("No messages. Write to start a chat session."),
          chatCount,
          page.getByLabel("Upgrade available"),
          page.getByText(/^antigravity paused until Sep 28, 12:00\sPM$/),
        ],
  );
  // The open menu and the open sheet hide the other elements from the accessibility tree, so the open step waits for them.
  await screenshot(
    page,
    "autopilot-levels",
    "/workstreams/owner/shop/12",
    () =>
      [
        "You start the tasks and merge them.",
        "Mobius starts the ready tasks. You merge.",
        "You start the tasks. Mobius merges after the Lead approves.",
        "Mobius starts the ready tasks and merges after the Lead approves.",
      ].map((text) => page.getByText(text, { exact: true })),
    async (device) => {
      for (const locator of chatReady(device)) {
        await expect(locator).toBeVisible();
      }
      await chatEnd(page);
      await page.getByRole("button", { name: "Autopilot: Off" }).filter({ visible: true }).click();
    },
    () => page.keyboard.press("Escape"),
  );
  // The route gives owner/shop#12 the level "Start and merge". The route ends after the screenshot.
  const triggerRoute = "**/api/workstreams";
  await page.route(triggerRoute, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      data: { repository: string; number: number; autopilot: string }[];
    };
    for (const workstream of body.data) {
      if (workstream.repository === "owner/shop" && workstream.number === 12) {
        workstream.autopilot = "start_and_merge";
      }
    }
    await route.fulfill({ response, json: body });
  });
  await screenshot(page, "autopilot-trigger", "/workstreams/owner/shop/12", (device) => [
    ...chatReady(device).filter((locator) => locator !== autopilotOff),
    page.getByRole("button", { name: "Autopilot: Start and merge" }).filter({ visible: true }),
    chatEnd,
  ]);
  await page.unroute(triggerRoute);
  await screenshot(
    page,
    "chat-listening",
    "/workstreams/owner/shop/12",
    (device) => [
      ...chatReady(device),
      chatEnd,
      main.getByRole("button", { name: "Stop voice input" }),
      voiceCard,
    ],
    () => main.getByRole("button", { name: "Start voice input" }).click(),
  );
  await page.route("**/api/voice/recordings", (route) =>
    route.fulfill({ json: { data: { id: "r1" } } }),
  );
  await page.route("**/api/voice/recordings/r1/chunks?*", (route) =>
    route.fulfill({
      json: {
        data: { committed: "Show the prices of the roses first.", draft: "Then the tulips" },
      },
    }),
  );
  await page.route("**/api/voice/recordings/r1/finish", (route) => route.fulfill(pending("c1")));
  await page.route("**/api/voice/conversions/c1", converted);
  await screenshot(
    page,
    "chat-live",
    "/workstreams/owner/shop/12",
    (device) => [
      ...chatReady(device),
      main.getByRole("button", { name: "Stop voice input" }),
      voiceCard.getByText("Show the prices of the roses first. Then the tulips", { exact: true }),
      chatEnd,
    ],
    () => main.getByRole("button", { name: "Start voice input" }).click(),
    async () => {
      await main.getByRole("button", { name: "Stop voice input" }).click();
      await main.getByRole("button", { name: "Remove voice" }).click();
      await main.getByLabel("Message to the Lead").fill("");
      await expect.poll(() => page.evaluate(storedDrafts)).toBe(0);
    },
  );
  await screenshot(
    page,
    "chat-voice-ready",
    "/workstreams/owner/shop/12",
    (device) => [
      ...chatReady(device),
      voiceCard.getByText("Voice 0:12", { exact: true }),
      main.getByRole("button", { name: "Remove voice" }),
      chatEnd,
    ],
    async () => {
      await page.evaluate(voiceDraft("ready"));
      await page.reload();
      await expect(main.getByLabel("Message to the Lead")).toHaveValue(spokenText);
    },
    async () => {
      await main.getByRole("button", { name: "Remove voice" }).click();
      await main.getByLabel("Message to the Lead").fill("");
      await expect.poll(() => page.evaluate(storedDrafts)).toBe(0);
    },
  );
  // The message waits in the queue, because its request has no answer.
  await page.route("**/api/chat/messages", () => {});
  await screenshot(
    page,
    "chat-voice-queued",
    "/workstreams/owner/shop/12",
    (device) => [
      ...chatReady(device),
      main.locator("[data-queued]").getByRole("group", { name: "Voice recording" }),
      main.getByLabel("Not sent yet"),
    ],
    async () => {
      await page.evaluate(queuedVoiceMessage);
      await page.reload();
      await expect(main.locator("[data-queued]")).toContainText("Voice 0:12");
      await showChatEnd(page);
    },
    () => page.evaluate(removeQueuedVoiceMessage),
  );
  await page.unroute("**/api/chat/messages");
  await page.unroute("**/api/voice/recordings");
  await page.unroute("**/api/voice/recordings/r1/chunks?*");
  await page.unroute("**/api/voice/recordings/r1/finish");
  await page.unroute("**/api/voice/conversions/c1");
  await page.route("**/api/voice/conversions/c2", () => {});
  await screenshot(
    page,
    "chat-converting",
    "/workstreams/owner/shop/12",
    (device) => [
      ...chatReady(device),
      voiceCard.getByText("Converting 0:12", { exact: true }),
      chatEnd,
    ],
    async () => {
      await page.evaluate(voiceDraft("converting"));
      await page.reload();
    },
    // A card that converts has no button to remove it. The next page load would convert it again.
    () => page.evaluate(clearDrafts),
  );
  await page.unroute("**/api/voice/conversions/c2");
  await page.route("**/api/voice/recordings", (route) =>
    route.fulfill({ status: 500, json: { error: "failed" } }),
  );
  await page.route("**/api/voice/transcriptions", (route) => route.fulfill(pending("c3")));
  await page.route("**/api/voice/conversions/c3", (route) =>
    route.fulfill({
      json: {
        data: {
          id: "c3",
          state: "failed",
          text: "",
          error: "The speech model is still starting",
        },
      },
    }),
  );
  await screenshot(
    page,
    "chat-voice-error",
    "/workstreams/owner/shop/12",
    (device) => [
      ...chatReady(device),
      main.getByText("The speech model is still starting"),
      main.getByRole("button", { name: "Send again" }),
      main.getByRole("button", { name: "Discard" }),
      chatEnd,
    ],
    async () => {
      await main.getByRole("button", { name: "Start voice input" }).click();
      await expect.poll(() => page.evaluate("samples")).toBeGreaterThan(0);
      await main.getByRole("button", { name: "Stop voice input" }).click();
    },
    async () => {
      await main.getByRole("button", { name: "Discard" }).click();
      await expect.poll(() => page.evaluate(storedDrafts)).toBe(0);
    },
  );
  await page.unroute("**/api/voice/recordings");
  await page.unroute("**/api/voice/transcriptions");
  await page.unroute("**/api/voice/conversions/c3");
  await screenshot(
    page,
    "chat-typing",
    "/workstreams/owner/shop/12",
    (device) => [
      ...typingReady(device),
      main.getByRole("button", { name: "Send", exact: true }),
      chatEnd,
    ],
    () => main.getByLabel("Message to the Lead").fill("Show the prices of the roses first."),
  );
  await main.getByLabel("Message to the Lead").fill("");
  await expect.poll(() => page.evaluate(storedDrafts)).toBe(0);
  await page.route("**/api/chat?*", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { data: { writing: boolean; stoppable: boolean } };
    body.data.writing = true;
    body.data.stoppable = true;
    await route.fulfill({ response, json: body });
  });
  const stopEnabled = () =>
    expect(main.getByRole("button", { name: "Stop the reply" })).toBeEnabled();
  await screenshot(
    page,
    "chat-writing",
    "/workstreams/owner/shop/12",
    (device) => [
      ...chatReady(device),
      main.getByRole("button", { name: "Stop the reply" }),
      chatEnd,
    ],
    stopEnabled,
  );
  await page.unroute("**/api/chat?*");
  await page.route("**/api/chat?*", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      data: {
        writing: boolean;
        stoppable: boolean;
        messages: { author: string; deliveredAt: string | null }[];
      };
    };
    body.data.writing = true;
    body.data.stoppable = true;
    for (const message of body.data.messages) {
      if (message.author === "Owner") {
        message.deliveredAt = null;
      }
    }
    await route.fulfill({ response, json: body });
  });
  const storedIcon = main.getByRole("img", { name: "Stored, waits for the agent" }).last();
  await screenshot(
    page,
    "chat-waiting",
    "/workstreams/owner/shop/12",
    (device) => [
      ...chatReady(device),
      storedIcon,
      main.getByText("The message waits for the Lead."),
      main.getByRole("button", { name: "Stop the reply" }),
    ],
    async () => {
      await stopEnabled();
      await storedIcon.scrollIntoViewIfNeeded();
    },
  );
  await page.unroute("**/api/chat?*");
  await page.route("**/api/chat?*", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { data: { writing: boolean; pausedUntil: string } };
    body.data.writing = true;
    body.data.pausedUntil = "2026-09-28T12:00:00Z";
    await route.fulfill({ response, json: body });
  });
  await screenshot(page, "chat-paused", "/workstreams/owner/shop/12", (device) => [
    ...chatReady(device),
    main.getByText(/^The Lead is paused until Sep 28, 12:00\sPM\.$/),
    chatEnd,
  ]);
  await page.unroute("**/api/chat?*");
  const limitNotice =
    "claude-code reached a usage limit. Mobius sends the prompt again at 2026-09-28 12:00 UTC.";
  await page.route("**/api/chat?*", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      data: { writing: boolean; pausedUntil: string; messages: Record<string, unknown>[] };
    };
    body.data.writing = true;
    body.data.pausedUntil = "2026-09-28T12:00:00Z";
    const fields = {
      action: null,
      browserId: "",
      cancelledAt: null,
      deliveredAt: null,
      displayOnly: false,
      failedAt: null,
      images: 0,
      inboxItems: [],
      links: [],
      selections: [],
      organization: "owner",
      question: null,
      repository: "owner/shop",
      stoppedAt: null,
      voice: false,
      voiceSeconds: 0,
      workstream: 12,
    };
    body.data.messages.push(
      {
        ...fields,
        id: 1_000_000,
        author: "Owner",
        text: "Show the prices of the roses first.",
        time: "2026-09-28T09:40:00Z",
      },
      {
        ...fields,
        id: 1_000_001,
        author: "Mobius",
        text: limitNotice,
        time: "2026-09-28T09:40:04Z",
      },
    );
    await route.fulfill({ response, json: body });
  });
  const ownerNote = main.locator("[data-message]", {
    hasText: "Show the prices of the roses first.",
  });
  const limitEnd = main.getByText(/^claude-code reached a usage limit\./);
  // The pause banner and the tray change the height of the list, and the list stays at its end when it is at its end.
  // Thus the scroll comes after the last locator of the layout. The end of the list is the position of the message
  // when the list is too short to put the message at the top.
  const ownerAtTop: Wait = () =>
    expect
      .poll(() =>
        ownerNote.evaluate((el) => {
          const list = el.parentElement;
          if (!list || list.dataset.ready !== "true") {
            return false;
          }
          el.scrollIntoView({ block: "start" });
          return (
            list.scrollHeight - list.scrollTop - list.clientHeight < 1 ||
            Math.abs(el.getBoundingClientRect().top - list.getBoundingClientRect().top) < 1
          );
        }),
      )
      .toBe(true);
  await screenshot(page, "chat-usage-limit", "/workstreams/owner/shop/12", (device) => [
    ...chatReady(device),
    ownerNote.getByRole("img", { name: "Stored, waits for the agent" }),
    limitEnd,
    ownerAtTop,
  ]);
  await page.unroute("**/api/chat?*");
  const stoppedRow = main.getByRole("listitem").filter({ hasText: "Add plan model" });
  const composer = main.locator("form");
  // The next device opens the page again, and it must not find a draft of the last device.
  const clearComposer = async () => {
    const remove = composer.getByRole("button", { name: /^Remove / });
    while ((await remove.count()) > 0) {
      const count = await remove.count();
      await remove.first().click();
      await expect(remove).toHaveCount(count - 1);
    }
    await main.getByLabel("Message to the Lead").fill("");
    await expect.poll(() => page.evaluate(storedDrafts)).toBe(0);
  };
  await screenshot(page, "chat-stop-reason", "/workstreams/owner/shop/12", (device) => [
    ...chatReady(device),
    stoppedRow.getByRole("button", { name: "Resume", exact: true }),
    chatEnd,
  ]);
  await screenshot(
    page,
    "chat-stop-details",
    "/workstreams/owner/shop/12",
    () => [page.getByRole("dialog", { name: "Add plan model" }), chatEnd],
    () => stoppedRow.getByRole("button", { name: "Resume", exact: true }).click(),
    () => page.keyboard.press("Escape"),
  );
  const photos = [
    { name: "plan.png", mimeType: "image/png", buffer: await png(page, 200, 150, "#2563eb") },
    { name: "cart.png", mimeType: "image/png", buffer: await png(page, 200, 150, "#16a34a") },
  ];
  await screenshot(
    page,
    "chat-images",
    "/workstreams/owner/shop/12",
    (device) => [
      ...typingReady(device),
      main.getByRole("img", { name: "Image 1" }),
      main.getByRole("img", { name: "Image 2" }),
      chatEnd,
    ],
    async () => {
      await main.getByLabel("Message to the Lead").fill("This is the new plan page.");
      await main.locator("input[type=file]").setInputFiles(photos);
      for (const name of ["Image 1", "Image 2"]) {
        await expect(main.getByRole("img", { name })).toHaveJSProperty("naturalWidth", 200);
      }
    },
    clearComposer,
  );
  await screenshot(
    page,
    "chat-inbox-item",
    "/workstreams/owner/shop/12",
    (device) => [
      ...chatReady(device),
      composer.locator("[data-attachment-card='inbox-item']"),
      composer.getByText("Add plan model"),
      composer.getByText("The agent asked a question"),
      composer.getByRole("button", { name: "Remove #41" }),
      composer.getByRole("img", { name: "Image 1" }),
      chatEnd,
    ],
    async () => {
      await stoppedRow
        .filter({ hasText: "The agent asked a question" })
        .getByRole("button", { name: "Chat about #41", exact: true })
        .click();
      await composer.getByRole("button", { name: "Remove #41" }).waitFor();
      await composer.locator("input[type=file]").setInputFiles(photos[0]);
      await expect(composer.getByRole("img", { name: "Image 1" })).toHaveJSProperty(
        "naturalWidth",
        200,
      );
    },
    clearComposer,
  );
  const quotedLead = main.locator("[data-message='1000100']");
  const quotes = [
    {
      source: "message",
      text: "in the morning",
      context: "First, cut the red roses in the morning.",
      reference: "",
      link: "",
      part: "",
      messageId: 1_000_100,
      messageAuthor: "Lead",
    },
    {
      source: "message",
      text: "Sort the white roses",
      context: "Sort the white roses",
      reference: "",
      link: "",
      part: "",
      messageId: 1_000_100,
      messageAuthor: "Lead",
    },
  ];
  let quoteSent = false;
  await page.route("**/api/chat?*", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { data: { messages: Record<string, unknown>[] } };
    const fields = {
      action: null,
      browserId: "",
      cancelledAt: null,
      deliveredAt: null,
      displayOnly: false,
      failedAt: null,
      images: 0,
      inboxItems: [],
      links: [],
      organization: "owner",
      question: null,
      repository: "owner/shop",
      stoppedAt: null,
      voice: false,
      voiceSeconds: 0,
      workstream: 12,
      time: "2026-10-15T12:00:00Z",
    };
    body.data.messages.push(
      {
        ...fields,
        id: 1_000_100,
        author: "Lead",
        selections: [],
        text: "The plan has two steps.\n\nFirst, cut the red roses in the morning.\n\n- Wash the buckets\n- Sort the white roses",
      },
      ...(quoteSent
        ? [
            {
              ...fields,
              id: 1_000_101,
              author: "Owner",
              selections: quotes,
              text: "Why in the morning?",
            },
          ]
        : []),
    );
    await route.fulfill({ response, json: body });
  });
  const quotePopover = page.getByRole("button", { name: "Add to chat" });
  const selectQuote = async (words: string) => {
    await showChatEnd(page);
    await selectText(quotedLead, words);
  };
  await screenshot(
    page,
    "chat-selection-popover",
    "/workstreams/owner/shop/12",
    (device) => [...chatReady(device), quotePopover],
    () => selectQuote("in the morning"),
    () => page.evaluate("getSelection().removeAllRanges()"),
  );
  await screenshot(
    page,
    "chat-selection-composer",
    "/workstreams/owner/shop/12",
    (device) => [
      ...chatReady(device),
      composer.locator("[data-attachment-card='selection']").first(),
      composer.locator("[data-attachment-card='selection']").last(),
    ],
    async () => {
      await expect(main.getByLabel("Message to the Lead")).toBeEditable();
      await selectQuote("in the morning");
      await quotePopover.click();
      await expect(composer.locator("[data-attachment-card='selection']")).toHaveCount(1);
      await selectQuote("Sort the white roses");
      await quotePopover.click();
      await expect(composer.locator("[data-attachment-card='selection']")).toHaveCount(2);
    },
    clearComposer,
  );
  const briefText =
    "Reward repeat customers.\n\n**Scope**\n- Points on every order\n- One **free** plan for staff";
  await routeBrief(page, "owner/shop", 12, briefText);
  const briefReady = (device: string) => [
    ...frame(device, drain, {}, "3"),
    main.getByText("#42 and #45 wait for your decision."),
    quotePopover,
    chatEnd,
  ];
  await screenshot(
    page,
    "chat-brief-selection-popover",
    "/workstreams/owner/shop/12",
    (device) => [...briefReady(device), briefOf(page).getByText("Points on every order")],
    async () => {
      await expect(main.getByLabel("Message to the Lead")).toBeEditable();
      const tab = await showBrief(page);
      await selectText(tab, "Points on every order");
    },
    () => page.evaluate("getSelection().removeAllRanges()"),
  );
  await screenshot(
    page,
    "chat-brief-selection-composer",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain, {}, "3"),
      main.getByText("#42 and #45 wait for your decision."),
      composer.locator("[data-attachment-card='selection']"),
      chatEnd,
    ],
    async () => {
      await expect(main.getByLabel("Message to the Lead")).toBeEditable();
      const tab = await showBrief(page);
      await selectText(tab, "Points on every order");
      await quotePopover.click();
      await expect(composer.locator("[data-attachment-card='selection']")).toHaveCount(1);
    },
    clearComposer,
  );
  await page.unroute("**/api/workstreams");
  quoteSent = true;
  await screenshot(
    page,
    "chat-selection-sent",
    "/workstreams/owner/shop/12",
    (device) => [
      ...chatReady(device),
      main.locator("[data-message='1000101'] [data-attachment-card='selection']").first(),
      main.locator("[data-message='1000101'] [data-attachment-card='selection']").last(),
    ],
    () => showChatEnd(page),
  );
  await page.unroute("**/api/chat?*");
  await page.unroute(inboxRoute);
  await routeInboxItems(page, [longTitleItem]);
  await screenshot(page, "chat-stop-long-title", "/workstreams/owner/shop/12", (device) => [
    ...frame(device, drain, {}, "2"),
    main.getByText(longTitle),
    main.getByRole("link", { name: "#409" }),
    chatEnd,
  ]);
  await page.unroute(inboxRoute);
  await page.route(inboxRoute, (route) =>
    route.fulfill({ json: { data: [longTitleItem, leadActionItem] } }),
  );
  await screenshot(
    page,
    "chat-waits",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain, {}, "2"),
      page.getByRole("heading", { name: "Waits for you (2)" }),
      main.getByRole("listitem").filter({ hasText: longTitle }),
      main.getByRole("listitem").filter({ hasText: leadActionItem.title }),
    ],
    async () => {
      const waits = page.getByRole("heading", { name: "Waits for you (2)" });
      await expect(waits).toBeVisible();
      await expect(main.getByRole("listitem").filter({ hasText: longTitle })).toBeVisible();
      await expect(
        main.getByRole("listitem").filter({ hasText: leadActionItem.title }),
      ).toBeVisible();
      await showChatEnd(page);
    },
  );
  await page.unroute(inboxRoute);
  await page.route(inboxRoute, (route) =>
    route.fulfill({ json: { data: [longTitleItem, leadActionItem] } }),
  );
  await setTray(page, "collapsed");
  await screenshot(
    page,
    "chat-waits-collapsed",
    "/workstreams/owner/shop/12",
    (device) => [...frame(device, drain, {}, "2"), trayToggle(page, 2, false)],
    async () => {
      await expect(trayToggle(page, 2, false)).toBeVisible();
      await expect(page.getByRole("list", { name: "Pending actions" })).toBeHidden();
      await showChatEnd(page);
    },
  );
  await setTray(page, "expanded");
  await screenshot(
    page,
    "chat-waits-typing",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain, {}, "2"),
      page.getByLabel("Message to the Lead"),
      ...(device === "desktop" ? [trayToggle(page, 2, true)] : []),
    ],
    async (device) => {
      await showChatEnd(page);
      await page.getByLabel("Message to the Lead").focus();
      await expect(page.getByLabel("Message to the Lead")).toBeFocused();
      await expect(trayToggle(page, 2, true)).toBeVisible({ visible: device === "desktop" });
    },
  );
  await setTray(page, "expanded");
  await page.unroute(inboxRoute);
  await page.route(inboxRoute, (route) =>
    route.fulfill({ json: { data: [coordinatorQuestion, coordinatorActionItem] } }),
  );
  await screenshot(
    page,
    "chat-coordinator-waits",
    "/chat",
    () => [
      trayToggle(page, 2, true),
      main.getByRole("listitem").filter({ hasText: coordinatorQuestion.title }),
      main.getByRole("listitem").filter({ hasText: coordinatorActionItem.title }),
    ],
    async () => {
      await expect(trayToggle(page, 2, true)).toBeVisible();
      await showChatEnd(page);
    },
  );
  await setTray(page, "collapsed");
  await screenshot(
    page,
    "chat-coordinator-waits-collapsed",
    "/chat",
    () => trayToggle(page, 2, false),
    async () => {
      await expect(trayToggle(page, 2, false)).toBeVisible();
      await showChatEnd(page);
    },
  );
  await setTray(page, "expanded");
  await page.unroute(inboxRoute);
  await page.route(inboxRoute, (route) =>
    route.fulfill({ json: { data: [coordinatorFailedItem] } }),
  );
  await screenshot(
    page,
    "chat-coordinator-failed",
    "/chat",
    () => [
      trayToggle(page, 1, true),
      main.getByRole("listitem").filter({ hasText: coordinatorFailedItem.title }),
      main.getByRole("button", { name: "Send again" }),
      main.getByRole("button", { name: "Dismiss" }),
    ],
    async () => {
      await expect(trayToggle(page, 1, true)).toBeVisible();
      await showChatEnd(page);
    },
  );
  await page.unroute(inboxRoute);
  const showTray = async () => {
    await page.getByRole("list", { name: "Pending actions" }).scrollIntoViewIfNeeded();
    await showChatEnd(page);
  };
  const missingTray = async (
    name: string,
    item: object,
    checkup: object,
    ready: () => Locator[],
  ) => {
    await page.route(inboxRoute, (route) => route.fulfill({ json: { data: [item] } }));
    await page.route(checkupRoute, (route) => route.fulfill({ json: { data: checkup } }));
    await screenshot(page, name, "/chat", () => [trayToggle(page, 1, true), ...ready()], showTray);
    await page.unroute(checkupRoute);
    await page.unroute(inboxRoute);
  };
  await missingTray(
    "chat-coordinator-missing-maintenance",
    missingMaintenanceItem,
    setupCheckup,
    () => [
      main.getByText(missingMaintenanceItem.title),
      main.getByRole("button", { name: "Create" }),
    ],
  );
  await missingTray("chat-coordinator-missing-skills", missingSkillsItem, setupCheckup, () => [
    main.getByText(missingSkillsItem.title),
    main.getByRole("button", { name: "Create" }),
  ]);
  await missingTray(
    "chat-coordinator-missing-skill-repository",
    missingSkillsItem,
    noSkillRepositoryCheckup,
    () => [
      main.getByRole("link", { name: "Open GitHub" }),
      main.getByText("Create owner/mobius-skills and give the Mobius App access to it."),
    ],
  );
  await missingTray(
    "chat-coordinator-missing-issue-repository",
    missingMaintenanceItem,
    noIssueRepositoryCheckup,
    () => [main.getByRole("button", { name: "Issue repository None", exact: true })],
  );
  await setTray(page, "expanded");
  await page.unroute(inboxRoute);
  await page.route(inboxRoute, (route) => route.fulfill({ json: { data: todoItems } }));
  await screenshot(
    page,
    "chat-waits-todo",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain),
      trayToggle(page, 1, true),
      main.getByText("Deployment todos"),
      main.getByRole("button", { name: "Complete todos (2)" }),
    ],
    async () => {
      await expect(trayToggle(page, 1, true)).toBeVisible();
      await expect(main.getByText("Deployment todos")).toBeVisible();
      await expect(main.getByRole("button", { name: "Complete todos (2)" })).toBeVisible();
      await showChatEnd(page);
    },
  );
  await screenshot(
    page,
    "chat-todo-back",
    "/workstreams/owner/shop/12",
    () => [
      page.getByRole("dialog").getByRole("heading", { name: "MOBIUS_SMTP_HOST" }),
      page.getByRole("dialog").getByRole("button", { name: "Back" }),
      page.getByRole("dialog").getByText("Mandatory env var"),
    ],
    async () => {
      await expect(main.getByRole("button", { name: "Complete todos (2)" })).toBeVisible();
      await main.getByRole("button", { name: "Complete todos (2)" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "MOBIUS_SMTP_HOST" }).click();
    },
  );
  await page.evaluate(() => localStorage.removeItem("tray"));
  await page.unroute(inboxRoute);
  await setQueueReason(page, "waits for a low load", "low_load");
  await screenshot(
    page,
    "chat-agents",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain),
      page
        .getByText(/Sep \d+, \d\d:\d\d [AP]M · Mobius prepares an upgrade/)
        .filter({ visible: true }),
      ...queueReasons.map((reason) => page.getByText(reason).filter({ visible: true })),
      page.getByRole("link", { name: "#41" }).filter({ visible: true }).first(),
      page.getByText("devin · swe-1.5 · high", { exact: true }).filter({ visible: true }).first(),
      page
        .getByText(/^Sep \d+, \d\d:\d\d [AP]M · waits for a low load/)
        .filter({ visible: true })
        .first(),
      chatTray,
      chatEnd,
    ],
    async (device) => {
      if (device === "phone") {
        await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
      }
      await page.getByRole("tab", { name: "Agents" }).filter({ visible: true }).click();
    },
  );
  // The engine closes the kept session of plants/garden#85 at 10:30 UTC, 42 minutes after this time.
  await page.clock.setFixedTime("2026-09-28T09:48:00Z");
  await screenshot(
    page,
    "chat-agents-kept",
    "/workstreams/plants/garden/11",
    (device) => [
      ...(device === "desktop"
        ? [drain, page.getByLabel("Work in another organization")]
        : [page.getByLabel("Upgrade available")]),
      main.getByText("No messages. Write to start a chat session."),
      page.getByRole("link", { name: "#85" }).filter({ visible: true }),
      page.getByText("Water the new beds", { exact: true }).filter({ visible: true }),
      page.getByText(/closes in 42 min/).filter({ visible: true }),
      page.getByText("kept", { exact: true }).filter({ visible: true }),
    ],
    async (device) => {
      if (device === "phone") {
        await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
      }
      await page.getByRole("tab", { name: "Agents" }).filter({ visible: true }).click();
      await page
        .getByText(/closes in 42 min/)
        .filter({ visible: true })
        .scrollIntoViewIfNeeded();
    },
  );
  await page.clock.setFixedTime(fixedTime);
  await screenshot(
    page,
    "chat-tasks",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain),
      chatTray,
      chatEnd,
      page.getByText("#45 Pick the plan limits", { exact: true }).filter({ visible: true }),
      page.getByText("waits for CI").filter({ visible: true }),
      page.getByText("waits for Lead").filter({ visible: true }),
      page.getByText(/^paused until Sep 28, 12:00\sPM$/).filter({ visible: true }),
      page.getByRole("button", { name: "Chat about #45" }).filter({ visible: true }),
      page.getByRole("link", { name: "Plan limits" }).filter({ visible: true }),
      page.getByText("1/3", { exact: true }).filter({ visible: true }),
      page.getByText("#22 Show the plan limit in the account menu").filter({ visible: true }),
      page.getByRole("link", { name: "Maintenance" }).filter({ visible: true }),
      page.getByText("evergreen", { exact: true }).filter({ visible: true }),
    ],
    async (device) => {
      if (device === "phone") {
        await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
      }
      await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
      await page
        .getByRole("link", { name: "Plan limits" })
        .filter({ visible: true })
        .scrollIntoViewIfNeeded();
      await page
        .getByRole("link", { name: "Maintenance" })
        .filter({ visible: true })
        .scrollIntoViewIfNeeded();
    },
  );
  await screenshot(
    page,
    "chat-tasks-project-folded",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain),
      chatTray,
      chatEnd,
      page.getByRole("link", { name: "Plan limits" }).filter({ visible: true }),
      page.getByText("1/3", { exact: true }).filter({ visible: true }),
      page.getByRole("button", { name: "Open Plan limits" }).filter({ visible: true }),
    ],
    async (device) => {
      if (device === "phone") {
        await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
      }
      await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
      await page
        .getByRole("button", { name: "Fold Plan limits" })
        .filter({ visible: true })
        .click();
      await expect(page.getByText("#22 Show the plan limit in the account menu")).toBeHidden();
      await page
        .getByRole("link", { name: "Plan limits" })
        .filter({ visible: true })
        .scrollIntoViewIfNeeded();
    },
  );
  await screenshot(
    page,
    "chat-tasks-closed",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain),
      chatTray,
      chatEnd,
      page.getByText("#45 Pick the plan limits", { exact: true }).filter({ visible: true }),
      page.getByText("waits for CI").filter({ visible: true }),
      page.getByText("waits for Lead").filter({ visible: true }),
      page.getByText("#36 Rename the plan table").filter({ visible: true }),
      page.getByText("#37 Remove the old plan page").filter({ visible: true }),
    ],
    async (device) => {
      if (device === "phone") {
        await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
      }
      await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
      await page.getByLabel("Show closed tasks").filter({ visible: true }).click();
    },
  );
  await routeClosedProject(page, tasksUrl);
  await screenshot(
    page,
    "chat-tasks-project-filtered",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain),
      chatTray,
      chatEnd,
      page.getByRole("link", { name: closedProjectTitle }).filter({ visible: true }),
      page.getByText("2/2", { exact: true }).filter({ visible: true }),
      page.getByText("No tasks match the filter.", { exact: true }).filter({ visible: true }),
    ],
    async (device) => {
      if (device === "phone") {
        await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
      }
      await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
      await page
        .getByText("No tasks match the filter.", { exact: true })
        .filter({ visible: true })
        .scrollIntoViewIfNeeded();
    },
  );
  await page.unroute(tasksUrl);
  await routeLongTask(page);
  await screenshot(
    page,
    "chat-tasks-long-title",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain),
      chatTray,
      chatEnd,
      page.getByText(longTaskTitle, { exact: false }).filter({ visible: true }),
    ],
    async (device) => {
      if (device === "phone") {
        await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
      }
      await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
    },
  );
  await page.unroute(tasksUrl);
  const openDetails = async (device: string) => {
    if (device === "phone") {
      await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
    }
    await page.getByRole("tab", { name: "Details" }).filter({ visible: true }).click();
  };
  const closeButton = page
    .getByRole("tabpanel", { name: "Details" })
    .getByRole("button", { name: "Close" });
  const created = page.getByText("Sep 28, 2026").filter({ visible: true });
  const evergreenSwitch = page
    .getByRole("tabpanel", { name: "Details" })
    .getByRole("switch", { name: "Evergreen" });
  await screenshot(
    page,
    "chat-details",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain),
      chatTray,
      chatEnd,
      created,
      page.getByText("Completed tasks").filter({ visible: true }),
      page
        .getByRole("tabpanel", { name: "Details" })
        .getByText("MCP servers", { exact: true })
        .filter({ visible: true }),
      page.getByRole("button", { name: "Change MCP servers" }).filter({ visible: true }),
      closeButton,
      evergreenSwitch,
    ],
    openDetails,
  );
  const sidebar = page.getByRole("navigation").first();
  const workstreamsLink = sidebar.getByRole("link", { name: "Workstreams" });
  const evergreenLink = sidebar.getByRole("link", { name: /^Integrate loyalty plans/ });
  const sidebarShowsEvergreen = (on: boolean) => async () => {
    if (page.viewportSize()?.width === viewports.desktop.width) {
      await expect
        .poll(
          async () =>
            (await workstreamsLink.boundingBox())!.y > (await evergreenLink.boundingBox())!.y,
        )
        .toBe(on);
    }
  };
  await screenshot(
    page,
    "chat-details-evergreen",
    "/workstreams/owner/shop/12",
    (device) => [...frame(device, drain), chatTray, chatEnd, created, evergreenSwitch],
    async (device) => {
      await openDetails(device);
      await evergreenSwitch.click();
      await expect(evergreenSwitch).toBeChecked();
      await sidebarShowsEvergreen(true)();
      await fixRecordTimes(page);
      await page.goto("/workstreams/owner/shop/12");
      await openDetails(device);
      await expect(evergreenSwitch).toBeChecked();
    },
    async () => {
      await evergreenSwitch.click();
      await expect(evergreenSwitch).not.toBeChecked();
      await sidebarShowsEvergreen(false)();
      await fixRecordTimes(page);
    },
  );
  await screenshot(
    page,
    "chat-details-maintenance",
    "/workstreams/owner/shop/14",
    (device) => [
      ...frame(device, drain),
      chatEnd,
      evergreenSwitch,
      page
        .getByText("Mobius manages this Workstream, so this value cannot change.")
        .filter({ visible: true }),
    ],
    async (device) => {
      await waitForEvergreen(page);
      await openDetails(device);
      await expect(evergreenSwitch).toBeChecked();
      await expect(evergreenSwitch).toBeDisabled();
    },
  );
  await screenshot(
    page,
    "chat-details-close",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain),
      chatTray,
      chatEnd,
      page
        .getByRole("dialog")
        .getByText('Mobius closes these items as "won\'t do". Each item gets a comment.'),
      page.getByRole("dialog").getByText("#41 Add plan model"),
      page.getByRole("dialog").getByText("#12 Integrate loyalty plans"),
    ],
    async (device) => {
      await openDetails(device);
      await expect(created).toBeVisible();
      await closeButton.click();
    },
  );
  // The server gives #38 an own Implementer setting. #39 has none.
  const openTasks = async (device: string) => {
    if (device === "phone") {
      await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
    }
    await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
  };
  const taskOf = (title: string) =>
    page.getByRole("listitem").filter({ hasText: title }).filter({ visible: true });
  const planPrices = taskOf("#38 Show the plan prices");
  const planReceipts = taskOf("#39 Send the plan receipts");
  const detailsPanel = page.getByRole("tabpanel", { name: "Details" });
  const settingSheet = (title: string) => page.getByRole("dialog", { name: title });
  const workstreamImplementer = "/e2e/workstreams/owner/shop/12/implementer";
  const setWorkstreamImplementer = async () => {
    expect((await page.request.put(workstreamImplementer)).ok()).toBe(true);
  };
  const clearWorkstreamImplementer = async () => {
    expect((await page.request.delete(workstreamImplementer)).ok()).toBe(true);
  };
  await screenshot(
    page,
    "chat-tasks-setting",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain),
      chatTray,
      chatEnd,
      planPrices.getByText("claude-code · sonnet · medium"),
      planReceipts.getByRole("button", { name: "Implementer of #39" }),
    ],
    async (device) => {
      await openTasks(device);
      await planPrices.scrollIntoViewIfNeeded();
    },
  );
  const taskSheet = settingSheet("Implementer of #38");
  await screenshot(
    page,
    "chat-tasks-setting-sheet",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain),
      chatTray,
      chatEnd,
      taskSheet.getByText("Default: devin · swe-1.5 · high (role)"),
      taskSheet.getByRole("button", { name: "Use the default" }),
      taskSheet.getByRole("button", { name: "Save" }),
    ],
    async (device) => {
      await openTasks(device);
      await planPrices.getByRole("button", { name: "Implementer of #38" }).click();
      await settingSheetReady(taskSheet);
    },
    () => page.keyboard.press("Escape"),
  );
  await screenshot(
    page,
    "chat-details-settings",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain),
      chatTray,
      chatEnd,
      detailsPanel.getByText("claude-code · opus · high"),
      detailsPanel.getByText("devin · swe-1.5 · high"),
      detailsPanel.getByRole("button", { name: "Change Lead" }),
      detailsPanel.getByRole("button", { name: "Change Implementer" }),
      detailsPanel.getByRole("button", { name: "Change Operator" }),
    ],
    openDetails,
  );
  const workstreamLeadSheet = settingSheet("Lead");
  await screenshot(
    page,
    "chat-details-lead-sheet",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain),
      chatTray,
      chatEnd,
      workstreamLeadSheet.getByText("Default: claude-code · opus · high (role)"),
      workstreamLeadSheet.getByRole("button", { name: "Save" }),
    ],
    async (device) => {
      await openDetails(device);
      await detailsPanel.getByRole("button", { name: "Change Lead" }).click();
      await settingSheetReady(workstreamLeadSheet);
    },
    () => page.keyboard.press("Escape"),
  );
  const workstreamOperatorSheet = settingSheet("Operator");
  await screenshot(
    page,
    "chat-details-operator-sheet",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain),
      chatTray,
      chatEnd,
      workstreamOperatorSheet.getByText(/^Default: .* \(role\)$/),
      workstreamOperatorSheet.getByRole("button", { name: "Save" }),
    ],
    async (device) => {
      await openDetails(device);
      await detailsPanel.getByRole("button", { name: "Change Operator" }).click();
      await settingSheetReady(workstreamOperatorSheet);
    },
    () => page.keyboard.press("Escape"),
  );
  // The organization plants has no MCP server until the next step adds two. plants/garden#19 shows no other Details tab.
  const mcpWorkstream = "/workstreams/plants/garden/19";
  const mcpSheet = settingSheet("MCP servers of #19");
  const openMcpSheet = async (device: string) => {
    await openDetails(device);
    await detailsPanel.getByRole("button", { name: "Change MCP servers" }).click();
  };
  // The Inbox of the organization plants has no item, so the frame has no Inbox count.
  const mcpFrame = (device: string) =>
    device === "desktop"
      ? [
          drain,
          page.getByLabel("Work in another organization"),
          page.locator('nav a[href="/workstreams/plants/garden/19"]'),
        ]
      : [page.getByLabel("Upgrade available")];
  await screenshot(
    page,
    "chat-details-mcp-none-sheet",
    mcpWorkstream,
    (device) => [
      ...mcpFrame(device),
      mcpSheet.getByText("No MCP servers."),
      mcpSheet.getByRole("link", { name: "Add a server" }),
    ],
    openMcpSheet,
    () => page.keyboard.press("Escape"),
  );
  const mcpServerIds = [
    await addMcpServer(page, "plants", {
      name: "makeadir",
      kind: "http",
      url: "https://mcp.example.com/mcp",
    }),
    await addMcpServer(page, "plants", { name: "search", kind: "stdio", command: "search-mcp" }),
  ];
  await selectMcpServers(page, "plants/garden/19", [mcpServerIds[0]]);
  await fixRecordTimes(page);
  await screenshot(
    page,
    "chat-details-mcp",
    mcpWorkstream,
    (device) => [
      ...mcpFrame(device),
      detailsPanel.getByText("MCP servers", { exact: true }),
      detailsPanel.getByText("makeadir", { exact: true }),
      detailsPanel.getByRole("button", { name: "Change MCP servers" }),
    ],
    openDetails,
  );
  await screenshot(
    page,
    "chat-details-mcp-sheet",
    mcpWorkstream,
    (device) => [
      ...mcpFrame(device),
      () => expect(mcpSheet.getByRole("checkbox", { name: /^makeadir/ })).toBeChecked(),
      mcpSheet.getByRole("checkbox", { name: /^search/ }),
      mcpSheet.getByRole("button", { name: "Save" }),
    ],
    openMcpSheet,
    () => page.keyboard.press("Escape"),
  );
  await deleteMcpServers(page, "plants", mcpServerIds);
  await deleteRecords(
    page,
    "plants/garden",
    19,
    "You set the MCP servers of the Workstream to makeadir.",
  );
  await setWorkstreamImplementer();
  await screenshot(
    page,
    "chat-details-implementer",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain),
      chatTray,
      chatEnd,
      detailsPanel.getByText("claude-code · sonnet · low"),
      detailsPanel.getByText("Workstream", { exact: true }),
      detailsPanel.getByRole("button", { name: "Change Implementer" }),
    ],
    openDetails,
  );
  const receiptsSheet = settingSheet("Implementer of #39");
  await screenshot(
    page,
    "chat-tasks-setting-sheet-workstream",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain),
      chatTray,
      chatEnd,
      receiptsSheet.getByText("Default: claude-code · sonnet · low (Workstream)"),
      receiptsSheet.getByRole("button", { name: "Save" }),
    ],
    async (device) => {
      await openTasks(device);
      await planReceipts.getByRole("button", { name: "Implementer of #39" }).click();
      await settingSheetReady(receiptsSheet);
    },
    () => page.keyboard.press("Escape"),
  );
  const pickSetting = async (label: string, value: string) => {
    await receiptsSheet.getByLabel(label, { exact: true }).click();
    await page.getByRole("menuitemradio", { name: value, exact: true }).click();
  };
  await screenshot(
    page,
    "chat-tasks-setting-sheet-antigravity",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain),
      chatTray,
      chatEnd,
      receiptsSheet.getByLabel("Effort", { exact: true }),
      receiptsSheet.getByRole("button", { name: "Save" }),
    ],
    async (device) => {
      await openTasks(device);
      await planReceipts.getByRole("button", { name: "Implementer of #39" }).click();
      await settingSheetReady(receiptsSheet);
      await pickSetting("Harness", "antigravity");
      await pickSetting("Model", "gemini-3-pro");
      await expect(receiptsSheet.getByLabel("Effort", { exact: true })).toHaveText("low");
    },
    () => page.keyboard.press("Escape"),
  );
  await clearWorkstreamImplementer();
  // The Inbox of the organization plants has no item, so the frame has no Inbox count.
  await screenshot(
    page,
    "chat-tasks-start",
    "/workstreams/plants/garden/19",
    (device) => [
      ...(device === "desktop"
        ? [
            drain,
            page.getByLabel("Work in another organization"),
            page.locator('nav a[href="/workstreams/plants/garden/19"]'),
          ]
        : [page.getByLabel("Upgrade available")]),
      page.getByRole("button", { name: "Start #70" }).filter({ visible: true }),
      page.getByRole("button", { name: "Start #71 when unblocked" }).filter({ visible: true }),
      page.getByRole("button", { name: "Chat about #70" }).filter({ visible: true }),
      page.getByRole("button", { name: "Chat about #71" }).filter({ visible: true }),
    ],
    async (device) => {
      if (device === "phone") {
        await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
      }
      await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
    },
  );
  await screenshot(
    page,
    "chat-task-attached",
    "/workstreams/plants/garden/19",
    (device) => [
      ...(device === "desktop"
        ? [
            drain,
            page.getByLabel("Work in another organization"),
            page.locator('nav a[href="/workstreams/plants/garden/19"]'),
          ]
        : [page.getByLabel("Upgrade available")]),
      main.locator("form").getByRole("button", { name: "Remove #70" }),
      main.locator("form").getByText("Order the bark"),
    ],
    async (device) => {
      if (device === "phone") {
        await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
      }
      await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
      await page.getByRole("button", { name: "Chat about #70" }).filter({ visible: true }).click();
      if (device === "phone") {
        await expect(page.getByRole("dialog", { name: "Tasks" })).toBeHidden();
      }
    },
    async () => {
      await main.locator("form").getByRole("button", { name: "Remove #70" }).click();
      await expect.poll(() => page.evaluate(storedDrafts)).toBe(0);
    },
  );
  const blockedReadyRoute = "**/api/workstreams/plants/garden/19/tasks";
  await page.route(blockedReadyRoute, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { data: { number: number; state: string }[] };
    for (const line of body.data) {
      if (line.number === 71) {
        line.state = "start waits";
      }
    }
    await route.fulfill({ response, json: body });
  });
  await screenshot(
    page,
    "chat-tasks-blocked-ready",
    "/workstreams/plants/garden/19",
    (device) => [
      ...(device === "desktop"
        ? [
            drain,
            page.getByLabel("Work in another organization"),
            page.locator('nav a[href="/workstreams/plants/garden/19"]'),
          ]
        : [page.getByLabel("Upgrade available")]),
      page.getByText("#71 Spread the bark").filter({ visible: true }),
      page
        .getByRole("button", { name: /#71 Spread the bark/ })
        .getByText("start waits", { exact: true })
        .filter({ visible: true }),
      page.getByText("blocked by #70").filter({ visible: true }),
    ],
    async (device) => {
      if (device === "phone") {
        await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
      }
      await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
    },
  );
  await page.unroute(blockedReadyRoute);
  await screenshot(
    page,
    "chat-tasks-start-waits",
    "/workstreams/plants/garden/19",
    (device) => [
      ...(device === "desktop"
        ? [
            drain,
            page.getByLabel("Work in another organization"),
            page.locator('nav a[href="/workstreams/plants/garden/19"]'),
          ]
        : [page.getByLabel("Upgrade available")]),
      page.getByText("#90 Choose the bark color").filter({ visible: true }),
      page.getByText("waits for the triage").filter({ visible: true }),
      page.getByText("start waits", { exact: true }).filter({ visible: true }),
      page.getByRole("button", { name: "Stop #90" }).filter({ visible: true }),
    ],
    async (device) => {
      if (device === "phone") {
        await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
      }
      await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
      await page
        .getByText("#90 Choose the bark color")
        .filter({ visible: true })
        .scrollIntoViewIfNeeded();
    },
  );
  const taskDetailRoute = "**/api/workstreams/plants/garden/19/tasks/plants/garden/71";
  await page.route(taskDetailRoute, (route) =>
    route.fulfill({
      json: {
        data: {
          body: "### Instructions\n- Wear protective gloves.\n- Spread 5 cm of bark evenly over each bed.\n- Keep bark away from rose stems.",
          pullRequest: 85,
          pullRequestUrl: "https://github.com/plants/garden/pull/85",
        },
      },
    }),
  );
  await screenshot(
    page,
    "chat-task-detail",
    "/workstreams/plants/garden/19",
    (device) => [
      ...(device === "desktop"
        ? [
            drain,
            page.getByLabel("Work in another organization"),
            page.locator('nav a[href="/workstreams/plants/garden/19"]'),
          ]
        : [page.getByLabel("Upgrade available")]),
      page.getByRole("button", { name: "Back to the tasks" }).filter({ visible: true }),
      page.getByRole("heading", { name: "#71 Spread the bark" }).filter({ visible: true }),
      page.getByText("blocked by #70").filter({ visible: true }),
      page.getByRole("link", { name: "PR #85" }).filter({ visible: true }),
      page.getByRole("link", { name: "Open on GitHub" }).filter({ visible: true }),
      page.getByRole("button", { name: "Chat", exact: true }).filter({ visible: true }),
      page.getByRole("heading", { name: "Instructions" }).filter({ visible: true }),
      page.getByText("Wear protective gloves.").filter({ visible: true }),
    ],
    async (device) => {
      if (device === "phone") {
        await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
      }
      await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
      await page
        .getByRole("tabpanel", { name: "Tasks" })
        .filter({ visible: true })
        .getByRole("button", { name: /#71 Spread the bark/ })
        .filter({ visible: true })
        .click();
    },
  );
  const taskComposer = page.locator("form:has(#side-task-input)").filter({ visible: true });
  await screenshot(
    page,
    "chat-task-detail-composer",
    "/workstreams/plants/garden/19",
    (device) => [
      ...(device === "desktop"
        ? [
            drain,
            page.getByLabel("Work in another organization"),
            page.locator('nav a[href="/workstreams/plants/garden/19"]'),
          ]
        : [page.getByLabel("Upgrade available")]),
      page.getByRole("heading", { name: "#71 Spread the bark" }).filter({ visible: true }),
      taskComposer.getByRole("button", { name: "Remove #71" }),
      taskComposer.getByText("Spread the bark"),
      () => expect(taskComposer.getByLabel("Message to the Lead")).toHaveValue("Is 5 cm enough?"),
    ],
    async (device) => {
      if (device === "phone") {
        await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
      }
      await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
      await page
        .getByRole("tabpanel", { name: "Tasks" })
        .filter({ visible: true })
        .getByRole("button", { name: /#71 Spread the bark/ })
        .filter({ visible: true })
        .click();
      const field = taskComposer.getByLabel("Message to the Lead");
      await expect(field).toBeEditable();
      await field.fill("Is 5 cm enough?");
    },
    async () => {
      await page.evaluate(clearDrafts);
      await expect.poll(() => page.evaluate(storedDrafts)).toBe(0);
    },
  );
  await page.route("**/api/chat?*", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { data: { messages: Record<string, unknown>[] } };
    if (!new URL(route.request().url()).searchParams.has("before")) {
      body.data.messages.push({
        id: 1_000_000,
        action: null,
        author: "Owner",
        browserId: "",
        cancelledAt: null,
        deliveredAt: "2026-10-15T12:00:00Z",
        displayOnly: false,
        failedAt: null,
        images: 0,
        inboxItems: [
          {
            reference: "#71",
            title: "Spread the bark",
            reason: "open",
            link: "https://github.com/plants/garden/issues/71",
          },
        ],
        links: [],
        selections: [],
        organization: "plants",
        question: null,
        repository: "plants/garden",
        stoppedAt: null,
        voice: false,
        voiceSeconds: 0,
        text: "Is this task ready?",
        time: "2026-10-15T12:00:00Z",
        workstream: 19,
      });
    }
    await route.fulfill({ response, json: body });
  });
  const taskCard = main
    .locator("[data-message]", { hasText: "Is this task ready?" })
    .locator("button[data-attachment-card='inbox-item']");
  await screenshot(
    page,
    "chat-task-card-detail",
    "/workstreams/plants/garden/19",
    (device) => [
      ...(device === "desktop"
        ? [
            drain,
            page.getByLabel("Work in another organization"),
            page.locator('nav a[href="/workstreams/plants/garden/19"]'),
          ]
        : [page.getByLabel("Upgrade available")]),
      page.getByRole("button", { name: "Back to the tasks" }).filter({ visible: true }),
      page.getByRole("heading", { name: "#71 Spread the bark" }).filter({ visible: true }),
      page.getByText("Wear protective gloves.").filter({ visible: true }),
      ...(device === "desktop" ? [taskCard] : []),
    ],
    async () => {
      await taskCard.click();
    },
  );
  await page.unroute("**/api/chat?*");
  const openTaskView = async (device: string) => {
    if (device === "phone") {
      await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
    }
    await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
    await page
      .getByRole("button", { name: /#71 Spread the bark/ })
      .filter({ visible: true })
      .click();
    await expect(taskComposer.getByLabel("Message to the Lead")).toBeEditable();
    const view = page.getByRole("tabpanel", { name: "Tasks" }).filter({ visible: true });
    await expect(view.getByText("Spread 5 cm of bark")).toBeVisible();
    await selectText(view, "Spread 5 cm of bark");
  };
  const taskFrame = (device: string) => [
    ...(device === "desktop"
      ? [
          drain,
          page.getByLabel("Work in another organization"),
          page.locator('nav a[href="/workstreams/plants/garden/19"]'),
        ]
      : [page.getByLabel("Upgrade available")]),
    page.getByRole("heading", { name: "#71 Spread the bark" }).filter({ visible: true }),
  ];
  await screenshot(
    page,
    "chat-task-selection-popover",
    "/workstreams/plants/garden/19",
    (device) => [
      ...taskFrame(device),
      page.getByRole("button", { name: "Add to chat" }),
      page.getByText("Spread 5 cm of bark").filter({ visible: true }),
    ],
    openTaskView,
    () => page.evaluate("getSelection().removeAllRanges()"),
  );
  await screenshot(
    page,
    "chat-task-selection-composer",
    "/workstreams/plants/garden/19",
    (device) => [...taskFrame(device), taskComposer.locator("[data-attachment-card='selection']")],
    async (device) => {
      await openTaskView(device);
      await page.getByRole("button", { name: "Add to chat" }).click();
      await expect(taskComposer.locator("[data-attachment-card='selection']")).toHaveCount(1);
    },
    async () => {
      await page.evaluate(clearDrafts);
      await expect.poll(() => page.evaluate(storedDrafts)).toBe(0);
    },
  );
  await page.unroute(taskDetailRoute);
  const recurringFrame = (device: string, number: number) =>
    device === "desktop"
      ? [
          drain,
          page.getByLabel("Work in another organization"),
          page.locator(`nav a[href="/workstreams/plants/garden/${number}"]`),
        ]
      : [page.getByLabel("Upgrade available")];
  const openRecurring = async (device: string) => {
    if (device === "phone") {
      await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
    }
    await page.getByRole("tab", { name: "Recurring" }).filter({ visible: true }).click();
  };
  const recurringPanel = page.getByRole("tabpanel", { name: "Recurring" });
  const checkRow = recurringPanel.getByRole("listitem").filter({ hasText: "Check the open pull" });
  const recurringChat = checkRow.getByRole("button", { name: /^Chat about recurring task \d+$/ });
  await screenshot(
    page,
    "chat-recurring",
    "/workstreams/plants/garden/50",
    (device) => [
      ...recurringFrame(device, 50),
      checkRow.getByText("0 8 * * 1-5 · Next Sep 29, 08:00 AM"),
      checkRow.getByText("Last: Sep 28, 12:00 PM manual"),
      recurringPanel.getByText("Paused", { exact: true }),
      recurringPanel.getByText("Project #53 Cost reports"),
      recurringPanel.getByRole("button", { name: "Resume" }),
      checkRow.getByRole("button", { name: "Run now" }),
      recurringChat,
    ],
    openRecurring,
  );
  await screenshot(
    page,
    "chat-recurring-history",
    "/workstreams/plants/garden/50",
    (device) => [
      ...recurringFrame(device, 50),
      recurringPanel.getByRole("heading", { name: "Recurring task" }),
      recurringPanel.getByText(
        "Check the open pull requests and tell me which ones wait for a review.",
      ),
      recurringPanel.getByRole("heading", { name: "History" }),
      recurringPanel.getByText("manual", { exact: true }),
      recurringPanel.getByText("skipped: the earlier event is not delivered yet"),
      recurringPanel.getByText("Sep 24, 08:00 AM"),
      recurringPanel.getByRole("button", { name: /^Chat about recurring task \d+$/ }),
    ],
    async (device) => {
      await openRecurring(device);
      await checkRow
        .getByRole("button", { name: /Check the open pull requests/ })
        .first()
        .click();
    },
  );
  const recurringDialog = page.getByRole("dialog", { name: "Delete the recurring task" });
  await screenshot(
    page,
    "chat-recurring-delete",
    "/workstreams/plants/garden/50",
    (device) => [
      ...recurringFrame(device, 50),
      recurringDialog.getByText("Check the open pull requests and tell me which ones wait"),
      recurringDialog.getByRole("button", { name: "Delete", exact: true }),
    ],
    async (device) => {
      await openRecurring(device);
      await checkRow.getByRole("button", { name: "Delete" }).click();
    },
    () => page.keyboard.press("Escape"),
  );
  const chatComposer = page.getByRole("main").locator("form");
  await screenshot(
    page,
    "chat-recurring-attached",
    "/workstreams/plants/garden/50",
    (device) => [
      ...recurringFrame(device, 50),
      chatComposer.getByText("Check the open pull requests and tell me which ones wait"),
      chatComposer.getByText("Cron: 0 8 * * 1-5"),
      chatComposer.getByRole("button", { name: /^Remove Recurring task \d+$/ }),
    ],
    async (device) => {
      await openRecurring(device);
      await expect(chatComposer.getByLabel("Message to the Lead")).toBeEditable();
      await recurringChat.click();
    },
    async () => {
      await page.evaluate(clearDrafts);
      await expect.poll(() => page.evaluate(storedDrafts)).toBe(0);
    },
  );
  await screenshot(
    page,
    "chat-recurring-empty",
    "/workstreams/plants/garden/55",
    (device) => [
      ...recurringFrame(device, 55),
      recurringPanel.getByText("No recurring task. Ask the Lead in the chat to add one."),
    ],
    openRecurring,
  );
  const otherRepositoryRoute = "**/api/workstreams/plants/garden/19/tasks";
  await page.route(otherRepositoryRoute, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { data: object[] };
    body.data.push({
      number: 5,
      title: "Pick the apples",
      kind: "task",
      evergreen: false,
      state: "open",
      depth: 0,
      repository: "plants/orchard",
      implementer: null,
      otherRepository: true,
      url: "https://github.com/plants/orchard/issues/5",
      blockedBy: [],
      startWait: "",
      merging: false,
      pausedUntil: null,
      wait: "",
    });
    await route.fulfill({ response, json: body });
  });
  await screenshot(
    page,
    "chat-tasks-other-repository",
    "/workstreams/plants/garden/19",
    (device) => [
      ...(device === "desktop"
        ? [
            drain,
            page.getByLabel("Work in another organization"),
            page.locator('nav a[href="/workstreams/plants/garden/19"]'),
          ]
        : [page.getByLabel("Upgrade available")]),
      page.getByText("plants/orchard#5 Pick the apples").filter({ visible: true }),
      page.getByRole("button", { name: "Start plants/orchard#5" }).filter({ visible: true }),
    ],
    async (device) => {
      if (device === "phone") {
        await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
      }
      await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
    },
  );
  await page.unroute(otherRepositoryRoute);
  const stopRoute = "**/api/workstreams/plants/garden/19/tasks";
  await page.route(stopRoute, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { data: object[] };
    body.data.push({
      number: 74,
      title: "Prune the hedge",
      kind: "task",
      evergreen: false,
      state: "working",
      depth: 0,
      repository: "plants/garden",
      implementer: null,
      otherRepository: false,
      url: "https://github.com/plants/garden/issues/74",
      blockedBy: [],
      startWait: "",
      merging: false,
      pausedUntil: null,
      wait: "",
    });
    await route.fulfill({ response, json: body });
  });
  await screenshot(
    page,
    "chat-tasks-stop",
    "/workstreams/plants/garden/19",
    (device) => [
      ...(device === "desktop"
        ? [
            drain,
            page.getByLabel("Work in another organization"),
            page.locator('nav a[href="/workstreams/plants/garden/19"]'),
          ]
        : [page.getByLabel("Upgrade available")]),
      page.getByText("#74 Prune the hedge").filter({ visible: true }),
      page.getByRole("button", { name: "Stop #74" }).filter({ visible: true }),
    ],
    async (device) => {
      if (device === "phone") {
        await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
      }
      await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
    },
  );
  await page.unroute(stopRoute);
  const ownerActionRoute = "**/api/workstreams/plants/garden/19/tasks";
  await page.route(ownerActionRoute, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { data: object[] };
    body.data.push({
      number: 75,
      title: "Deploy the hedge",
      kind: "task",
      evergreen: false,
      state: "waits for Owner action",
      depth: 0,
      repository: "plants/garden",
      implementer: null,
      otherRepository: false,
      url: "https://github.com/plants/garden/issues/75",
      blockedBy: [],
      startWait: "",
      merging: false,
      pausedUntil: null,
      wait: "",
    });
    await route.fulfill({ response, json: body });
  });
  await screenshot(
    page,
    "chat-owner-action",
    "/workstreams/plants/garden/19",
    (device) => [
      ...(device === "desktop"
        ? [
            drain,
            page.getByLabel("Work in another organization"),
            page.locator('nav a[href="/workstreams/plants/garden/19"]'),
          ]
        : [page.getByLabel("Upgrade available")]),
      page.getByText("#75 Deploy the hedge").filter({ visible: true }),
      page.getByText("waits for Owner action").filter({ visible: true }),
    ],
    async (device) => {
      if (device === "phone") {
        await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
      }
      await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
    },
  );
  await page.unroute(ownerActionRoute);
  const mergingRoute = "**/api/workstreams/plants/garden/19/tasks";
  await page.route(mergingRoute, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { data: object[] };
    body.data.push({
      number: 76,
      title: "Merge the hedge",
      kind: "task",
      evergreen: false,
      state: "review",
      depth: 0,
      repository: "plants/garden",
      implementer: null,
      otherRepository: false,
      url: "https://github.com/plants/garden/issues/76",
      blockedBy: [],
      startWait: "",
      merging: true,
      pausedUntil: null,
      wait: "",
    });
    await route.fulfill({ response, json: body });
  });
  await screenshot(
    page,
    "chat-merging-task",
    "/workstreams/plants/garden/19",
    (device) => [
      ...(device === "desktop"
        ? [
            drain,
            page.getByLabel("Work in another organization"),
            page.locator('nav a[href="/workstreams/plants/garden/19"]'),
          ]
        : [page.getByLabel("Upgrade available")]),
      page.getByText("#76 Merge the hedge").filter({ visible: true }),
      page.getByText("approved", { exact: true }).filter({ visible: true }),
    ],
    async (device) => {
      if (device === "phone") {
        await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
      }
      await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
    },
  );
  await page.unroute(mergingRoute);
  await screenshot(page, "chat-all-tasks-closed", "/workstreams/owner/shop/13", (device) => [
    ...frame(device, drain),
    main.getByText("All tasks are closed."),
    main.getByText("Change the prices for each season."),
  ]);
  const reportedFinishedRoute = "**/api/workstreams";
  await page.route(reportedFinishedRoute, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      data: {
        repository: string;
        number: number;
        allTasksClosed: boolean;
        reportedFinished: boolean;
      }[];
    };
    for (const workstream of body.data) {
      if (workstream.repository === "owner/shop" && workstream.number === 13) {
        workstream.allTasksClosed = false;
        workstream.reportedFinished = true;
      }
    }
    await route.fulfill({ response, json: body });
  });
  await screenshot(page, "chat-reported-finished", "/workstreams/owner/shop/13", (device) => [
    ...frame(device, drain),
    main.getByText("The Lead reported the Workstream as finished."),
    main.getByRole("button", { name: "Close Workstream" }),
    main.getByText("Change the prices for each season."),
  ]);
  await page.unroute(reportedFinishedRoute);
  const openTodosRoute = "**/api/workstreams";
  await page.route(openTodosRoute, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      data: {
        repository: string;
        number: number;
        openTodos: number;
      }[];
    };
    for (const workstream of body.data) {
      if (workstream.repository === "owner/shop" && workstream.number === 13) {
        workstream.openTodos = 2;
      }
    }
    await route.fulfill({ response, json: body });
  });
  await screenshot(page, "chat-open-todos", "/workstreams/owner/shop/13", (device) => [
    ...frame(device, drain),
    main.getByText("All tasks are closed. 2 open todos."),
    main.getByText("Change the prices for each season."),
  ]);
  await page.unroute(openTodosRoute);
  await screenshot(page, "chat-coordinator", "/chat", (device) => [
    chatCount,
    ...frame(device, drain),
    main.getByText("Sell gift cards in the shop."),
    chatEnd,
  ]);
  // The Inbox of the server has one item. The route adds one item of each other kind.
  let mergeState: {
    merging: boolean;
    mergeRefusal: string;
    mergeQueuePlace: number | null;
    mergeQueueSize: number;
  } = { merging: false, mergeRefusal: "", mergeQueuePlace: null, mergeQueueSize: 0 };
  // While the todos block, they belong to the pull request of the ready for review item.
  let blocked = true;
  const longTodoName =
    "internal/config/roles/lead/context/default_context_file_path_for_the_lead_role.toml";
  let moreTodos = false;
  const todoPullRequest = () => {
    const number = blocked ? 44 : 1110;
    return {
      pullRequest: number,
      pullRequestUrl: `https://github.com/owner/shop/pull/${number}`,
    };
  };
  await page.route("/api/inbox", async (route) => {
    const response = await route.fetch();
    const { data } = (await response.json()) as { data: object[] };
    const link = "https://github.com/owner/shop";
    const item = {
      dismissedAt: null,
      action: null,
      answer: "",
      mergeRefusal: "",
      merging: false,
      todo: null,
      withdrawn: false,
      questions: [],
      organization: "owner",
      repository: "owner/shop",
      workstreamRepository: "owner/shop",
      workstream: 12,
      time: "2026-09-28T09:30:00Z",
      title: "",
      reason: "",
      link: "",
      pullRequest: 0,
      pullRequestUrl: "",
      reportUrl: "",
      blockingTodos: [],
      mergeQueuePlace: null,
      mergeQueueSize: 0,
    };
    await route.fulfill({
      json: {
        data: [
          ...data,
          {
            ...item,
            id: 101,
            issue: 42,
            kind: "stopped",
            title: "Let customers change plans",
            reason: "The implementer session hung",
            text: "Mobius stopped the implementer session 7. It had no activity after 3 retries. The session worked on #42.",
            link: `${link}/issues/42`,
          },
          {
            ...item,
            id: 102,
            issue: 41,
            kind: "lost",
            title: "Add plan model",
            reason: "Mobius lost the task",
            text: "Mobius lost the state of this task. Add mobius:ready to start again.",
            link: `${link}/issues/41`,
          },
          {
            ...item,
            id: 103,
            issue: 30,
            kind: "ready for review",
            title: "Name the plan tiers",
            reason: "PR #44 is ready to merge",
            text: 'Pull request #44 of #30 "Name the plan tiers" is ready for review.',
            link: `${link}/issues/30`,
            pullRequest: 44,
            pullRequestUrl: `${link}/pull/44`,
            reportUrl: `${link}/pull/44#issuecomment-1`,
            ...mergeState,
            ...(blocked ? { mergeRefusal: "Mobius merges after you close the open todos." } : {}),
            blockingTodos: blocked ? [100, 105, ...(moreTodos ? [107] : [])] : [],
          },
          {
            ...item,
            id: 100,
            issue: 40,
            kind: "todo",
            title: "MOBIUS_SMTP_HOST",
            reason: "mandatory · Deployment needs",
            text: "env_var: MOBIUS_SMTP_HOST",
            link: `${link}/issues/40`,
            ...todoPullRequest(),
            todo: {
              kind: "env_var",
              name: "MOBIUS_SMTP_HOST",
              path: "internal/config/config.go",
              line: 42,
              mandatory: true,
              reason: "The server reads it at the start and has no default.",
              note: "",
              dismissable: false,
              afterMerge: false,
            },
          },
          {
            ...item,
            id: 105,
            issue: 43,
            kind: "todo",
            title: "Run the plan import",
            reason: "optional · Deployment needs",
            text: "manual_step: Run the plan import",
            link: `${link}/issues/43`,
            ...todoPullRequest(),
            todo: {
              kind: "manual_step",
              name: "Run the plan import",
              path: "docs/install.md",
              line: 12,
              mandatory: false,
              reason: "The old plans need the import once.",
              note: "",
              dismissable: true,
              afterMerge: false,
            },
          },
          ...(moreTodos
            ? [
                {
                  ...item,
                  id: 106,
                  issue: 44,
                  kind: "todo",
                  title: "roles.lead.context",
                  reason: "mandatory · Deployment needs",
                  text: "config: roles.lead.context",
                  link: `${link}/issues/44`,
                  ...todoPullRequest(),
                  todo: {
                    kind: "config",
                    name: "roles.lead.context",
                    path: "internal/config/config.go",
                    line: 88,
                    mandatory: true,
                    reason: "An older release refuses the key. Add it after the upgrade.",
                    note: "",
                    dismissable: false,
                    afterMerge: true,
                  },
                },
                {
                  ...item,
                  id: 107,
                  issue: 45,
                  kind: "todo",
                  title: longTodoName,
                  reason: "mandatory · Deployment needs",
                  text: `env_var: ${longTodoName}`,
                  link: `${link}/issues/45`,
                  ...todoPullRequest(),
                  todo: {
                    kind: "env_var",
                    name: longTodoName,
                    path: "internal/config/config.go",
                    line: 61,
                    mandatory: true,
                    reason: "The mail sender has no default port.",
                    note: "",
                    dismissable: false,
                    afterMerge: false,
                  },
                },
              ]
            : []),
          {
            ...item,
            id: 104,
            issue: 12,
            kind: "Lead failed",
            title: `Lead of #12 Integrate loyalty plans did not get: "Start the work on the plan tiers."`,
            reason: "The Lead did not get your message",
            text: "Start the work on the plan tiers.",
          },
        ],
      },
    });
  });
  const inboxReady = (device: string) => [
    chatCount,
    ...frame(device, drain, { organizations: true }, blocked ? "5" : "6"),
    main.getByText("Integrate loyalty plans", { exact: true }),
    main.getByText("Let customers change plans"),
    main.getByText(
      `Lead of #12 Integrate loyalty plans did not get: "Start the work on the plan tiers."`,
    ),
    main.getByText("The Lead did not get your message"),
    main.getByRole("button", { name: `Complete todos (${moreTodos ? 4 : 2})` }),
  ];
  await screenshot(page, "inbox", "/inbox", inboxReady);
  const todoRow = main.getByRole("listitem").filter({ hasText: "Name the plan tiers" });
  await screenshot(
    page,
    "inbox-todo",
    "/inbox",
    (device) => [
      ...inboxReady(device),
      todoRow.getByRole("button", { name: "Complete todos (2)" }),
      todoRow.getByRole("link", { name: "Open PR" }),
      todoRow.getByText("Mobius merges after you close the open todos."),
    ],
    async () => {
      await expect(todoRow.getByRole("button", { name: "Complete todos (2)" })).toBeVisible();
      await todoRow.evaluate((el) => el.scrollIntoView({ block: "center" }));
    },
  );
  moreTodos = true;
  await screenshot(
    page,
    "inbox-todo-list",
    "/inbox",
    () => [
      page.getByRole("dialog").getByRole("heading", { name: "Todos of PR #44" }),
      page.getByRole("dialog").getByRole("button", { name: "MOBIUS_SMTP_HOST" }),
      page.getByRole("dialog").getByRole("button", { name: "Run the plan import" }),
      page.getByRole("dialog").getByText("optional", { exact: true }),
      page.getByRole("dialog").getByRole("button", { name: "roles.lead.context" }),
      page.getByRole("dialog").getByText("after merge", { exact: true }),
      page.getByRole("dialog").getByRole("button", { name: longTodoName }),
    ],
    async (device) => {
      for (const locator of inboxReady(device)) {
        await expect(locator).toBeVisible();
      }
      await todoRow.getByRole("button", { name: "Complete todos (4)" }).click();
    },
  );
  await screenshot(
    page,
    "inbox-todo-back",
    "/inbox",
    () => [
      page.getByRole("dialog").getByRole("heading", { name: "MOBIUS_SMTP_HOST" }),
      page.getByRole("dialog").getByRole("button", { name: "Back" }),
      page.getByRole("dialog").getByText("Mandatory env var"),
    ],
    async (device) => {
      for (const locator of inboxReady(device)) {
        await expect(locator).toBeVisible();
      }
      await todoRow.getByRole("button", { name: "Complete todos (4)" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "MOBIUS_SMTP_HOST" }).click();
    },
  );
  moreTodos = false;
  blocked = false;
  const [mandatoryTodo] = todoItems;
  const afterMergeTodo = {
    ...mandatoryTodo,
    id: 106,
    title: "roles.lead.context",
    text: "config: roles.lead.context",
    todo: {
      ...mandatoryTodo.todo,
      kind: "config",
      name: "roles.lead.context",
      path: "internal/config/config.go",
      line: 88,
      reason: "An older release refuses the key. Add it after the upgrade to this release.",
      afterMerge: true,
    },
  };
  await page.route(inboxRoute, (route) => route.fulfill({ json: { data: [afterMergeTodo] } }));
  const afterMergeRow = main.getByRole("listitem").filter({ hasText: "Deployment todos" });
  await screenshot(page, "inbox-todo-after-merge", "/inbox", (device) => [
    ...frame(device, drain, { organizations: true }),
    afterMergeRow.getByText("Deployment todos"),
    afterMergeRow.getByRole("button", { name: "Complete todos (1)" }),
  ]);
  await screenshot(
    page,
    "todo-dialog-after-merge",
    "/inbox",
    () => [
      page.getByRole("dialog").getByText("Mandatory config"),
      page
        .getByRole("dialog")
        .getByText("Do this step after the merge. This todo does not block the merge."),
      page.getByRole("dialog").getByRole("textbox", { name: "Note" }),
    ],
    async () => {
      await expect(afterMergeRow.getByRole("button", { name: "Complete todos (1)" })).toBeVisible();
      await afterMergeRow.getByRole("button", { name: "Complete todos (1)" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "roles.lead.context" }).click();
    },
  );
  await page.unroute(inboxRoute);
  await page.route(inboxRoute, (route) => route.fulfill({ json: { data: [ownerActionItem] } }));
  const ownerActionRow = main.getByRole("listitem").filter({ hasText: "wrangler login" });
  await screenshot(page, "inbox-owner-action", "/inbox", (device) => [
    ...frame(device, drain, { organizations: true }),
    ownerActionRow.getByText("Owner action", { exact: true }),
    ownerActionRow.getByRole("link", { name: "PR #1110" }),
    ownerActionRow.getByRole("button", { name: "Done" }),
    ownerActionRow.getByRole("link", { name: "Open PR" }),
  ]);
  await screenshot(
    page,
    "owner-action-done",
    "/inbox",
    () => [
      page
        .getByRole("dialog")
        .getByRole("heading", { name: "Run wrangler login on the Mobius server" }),
      page.getByRole("dialog").getByRole("link", { name: "PR #1110 ↗" }),
      page
        .getByRole("dialog")
        .getByText("Mobius starts the next round after you mark the action as done."),
      page.getByRole("dialog").getByRole("textbox", { name: "Note" }),
    ],
    async () => {
      await expect(ownerActionRow.getByRole("button", { name: "Done" })).toBeVisible();
      await ownerActionRow.getByRole("button", { name: "Done" }).click();
    },
  );
  await page.unroute(inboxRoute);
  // Radix hides the page behind the panel from the role queries, so the open step waits for the page first.
  const openPanel = (button: string, index: number) => async (device: string) => {
    for (const locator of inboxReady(device)) {
      await expect(locator).toBeVisible();
    }
    await main.getByRole("button", { name: button }).nth(index).click();
  };
  await screenshot(
    page,
    "inbox-details",
    "/inbox",
    () => [
      page.getByRole("dialog").getByText("is ready for review."),
      page.getByRole("dialog").getByRole("link", { name: "Approval report" }),
    ],
    openPanel("Details", 1),
  );
  await screenshot(
    page,
    "todo-dialog",
    "/inbox",
    () => [
      page.getByRole("dialog").getByText("Mandatory env var"),
      page.getByRole("dialog").getByText("File: internal/config/config.go:42"),
      page.getByRole("dialog").getByText("This todo blocks the merge until you complete it."),
      page.getByRole("dialog").getByRole("textbox", { name: "Note" }),
    ],
    async (device) => {
      await openPanel("Complete todos", 0)(device);
      await page.getByRole("dialog").getByRole("button", { name: "MOBIUS_SMTP_HOST" }).click();
    },
  );
  await screenshot(
    page,
    "todo-dialog-optional",
    "/inbox",
    () => [
      page.getByRole("dialog").getByText("Optional manual step"),
      page
        .getByRole("dialog")
        .getByText("This todo blocks the merge until you complete or dismiss it."),
      page.getByRole("dialog").getByRole("button", { name: "Dismiss" }),
    ],
    async (device) => {
      await openPanel("Complete todos", 0)(device);
      await page.getByRole("dialog").getByRole("button", { name: "Run the plan import" }).click();
    },
  );
  await screenshot(
    page,
    "inbox-answer",
    "/inbox",
    () => [
      page.getByRole("dialog").getByText("#45 needs a decision: one seat limit"),
      page.getByRole("dialog").getByRole("textbox", { name: "Your answer" }),
    ],
    openPanel("Answer", 0),
  );
  await screenshot(
    page,
    "inbox-answer-input",
    "/inbox",
    () => page.getByRole("dialog").getByRole("textbox", { name: "Your answer" }),
    async (device) => {
      await openPanel("Answer", 0)(device);
      await page.getByRole("dialog").getByRole("textbox", { name: "Your answer" }).click();
    },
  );
  const questionKey = await answerDraftKeyOf(page, (item) => item.kind === "question");
  await screenshot(
    page,
    "inbox-answer-attachments",
    "/inbox",
    () => [
      page.getByRole("dialog").getByRole("textbox", { name: "Your answer" }),
      page.getByRole("dialog").locator("[data-attachment-card='inbox-item']"),
      page.getByRole("dialog").locator("[data-attachment-card='selection']"),
      page.getByRole("dialog").getByRole("img", { name: "Image 1" }),
      page.getByRole("dialog").getByRole("button", { name: "Send" }),
    ],
    async (device) => {
      await attachToPanel(page, questionKey, () => openPanel("Answer", 0)(device));
    },
    async () => {
      await page.keyboard.press("Escape");
      await page.evaluate(clearDrafts);
      await page.reload();
    },
  );
  const readyRow = main.getByRole("listitem").filter({ hasText: "Name the plan tiers" });
  const merged = noticeOf(page, "You started the merge of PR #44.");
  await screenshot(page, "inbox-merge", "/inbox", (device) => [
    ...inboxReady(device),
    readyRow.getByRole("button", { name: "Merge" }),
  ]);
  await page.route("**/api/inbox/103/merge", (route) =>
    route.fulfill({
      json: {
        data: {
          dismissedAt: null,
          action: null,
          answer: "",
          mergeRefusal: "",
          merging: true,
          todo: null,
          withdrawn: false,
          questions: [],
          organization: "owner",
          repository: "owner/shop",
          workstreamRepository: "owner/shop",
          workstream: 12,
          time: "2026-09-28T09:30:00Z",
          id: 103,
          issue: 30,
          kind: "ready for review",
          title: "Name the plan tiers",
          reason: "PR #44 is ready to merge",
          text: 'Pull request #44 of #30 "Name the plan tiers" is ready for review.',
          link: "https://github.com/owner/shop/issues/30",
          pullRequest: 44,
          pullRequestUrl: "https://github.com/owner/shop/pull/44",
          reportUrl: "https://github.com/owner/shop/pull/44#issuecomment-1",
          blockingTodos: [],
          mergeQueuePlace: null,
          mergeQueueSize: 0,
        },
        record: "You started the merge of PR #44.",
      },
    }),
  );
  await screenshot(
    page,
    "inbox-merging",
    "/inbox",
    () => readyRow.getByRole("button", { name: "Merging" }),
    async (device) => {
      for (const locator of inboxReady(device)) {
        await expect(locator).toBeVisible();
      }
      await readyRow.getByRole("button", { name: "Merge" }).click();
      await skipNotice(page, merged);
    },
  );
  await screenshot(
    page,
    "notice-merge",
    "/inbox",
    () => [merged, readyRow.getByRole("button", { name: "Merging" })],
    async (device) => {
      for (const locator of inboxReady(device)) {
        await expect(locator).toBeVisible();
      }
      await readyRow.getByRole("button", { name: "Merge" }).click();
      await holdNotice(page, merged);
    },
    () => releaseNotice(page),
  );
  await page.unroute("**/api/inbox/103/merge");
  mergeState = {
    merging: false,
    mergeRefusal: "Pull request #44 is not mergeable: the check run Build failed.",
    mergeQueuePlace: null,
    mergeQueueSize: 0,
  };
  await screenshot(page, "inbox-merge-refusal", "/inbox", (device) => [
    ...inboxReady(device),
    readyRow.getByText(mergeState.mergeRefusal),
    readyRow.getByRole("button", { name: "Merge" }),
  ]);
  mergeState = {
    merging: false,
    mergeRefusal: "",
    mergeQueuePlace: 2,
    mergeQueueSize: 4,
  };
  await screenshot(
    page,
    "inbox-merge-queue",
    "/inbox",
    (device) => [...inboxReady(device), readyRow.getByText("Merge queue · 2 of 4")],
    async () => {
      await expect(readyRow.getByText("Merge queue · 2 of 4")).toBeAttached();
      await readyRow.evaluate((el) => el.scrollIntoView({ block: "nearest", inline: "start" }));
    },
  );
  mergeState = { merging: false, mergeRefusal: "", mergeQueuePlace: null, mergeQueueSize: 0 };
  await page.unroute("/api/inbox");
  await page.route("**/api/ci-stops", (route) =>
    route.fulfill({
      json: {
        data: [
          {
            repository: "owner/shop",
            branch: "main",
            workflow: "Continuous integration of the checkout service",
            runUrl: "https://github.com/owner/shop/actions/runs/1",
            issue: 30,
            issueUrl: "https://github.com/owner/shop/issues/30",
          },
        ],
      },
    }),
  );
  await screenshot(page, "ci-stop", "/workstreams", (device) => [
    ...frame(device, drain, { organizations: true }),
    page.getByText("Dispatch stopped in owner/shop: CI fails on main"),
    page.getByRole("link", { name: "#30" }),
  ]);
  expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(
    true,
  );
  await page.unroute("**/api/ci-stops");
  await page.unroute("/api/unread");
  await page.unroute("/api/chat/seen");

  // The chat shows its last message, and the agent list hides each stopped agent.
  await page.setViewportSize(viewports.desktop);
  await page.goto("/workstreams/owner/shop/12");
  await expect(main.getByText("#42 and #45 wait for your decision.")).toBeInViewport();
  const agents = page.getByRole("complementary");
  await page.getByRole("tab", { name: "Agents" }).filter({ visible: true }).click();
  const stopped = agents.getByText("stopped", { exact: true });
  await expect(stopped).toHaveCount(0);
  await agents.getByRole("switch", { name: "Show stopped agents" }).click();
  await expect(stopped).toHaveCount(2);

  // A wide message scrolls inside the message. The page does not scroll to the side.
  await page.setViewportSize({ width: 375, height: 667 });
  await page.goto("/workstreams/owner/shop/12");
  await expect(main.getByText("What is the state of the plans?")).toBeVisible();
  expect(
    await page.evaluate(
      `${wide("main pre")} && ${wide("main table")} && document.documentElement.scrollWidth <= window.innerWidth`,
    ),
  ).toBe(true);
  await setQueueReason(page, "", "");
  await screenshot(
    page,
    "transcript-panel",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain),
      chatTray,
      chatEnd,
      page.getByText("The plan prices are in cents now.").filter({ visible: true }),
    ],
    async (device) => {
      if (device === "phone") {
        await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
      }
      await page.getByRole("tab", { name: "Agents" }).filter({ visible: true }).click();
      await page
        .getByRole("button", {
          name: /^Implementer #41 Add plan model devin · swe-1.5 · high · Sep \d+, \d\d:\d\d [AP]M$/,
        })
        .filter({ visible: true })
        .click();
      await logConnected(page);
    },
  );
  await setQueueReason(page, "waits for a low load", "low_load");
  await screenshot(
    page,
    "transcript-panel-start-check",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain),
      chatTray,
      chatEnd,
      page.getByRole("button", { name: "Start the check now" }).filter({ visible: true }),
    ],
    async (device) => {
      if (device === "phone") {
        await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
      }
      await page.getByRole("tab", { name: "Agents" }).filter({ visible: true }).click();
      await page
        .getByRole("button", {
          name: /^Implementer #41 Add plan model devin · swe-1.5 · high · Sep \d+, \d\d:\d\d [AP]M · waits for a low load/,
        })
        .filter({ visible: true })
        .click();
      await logConnected(page);
      const last = page.getByText("The plan prices are in cents now.").filter({ visible: true });
      await expect
        .poll(() =>
          last.evaluate((el) => {
            const list = el.closest("ul[data-version]");
            if (
              !list ||
              !list.lastElementChild?.textContent?.includes("The plan prices are in cents now.")
            ) {
              return false;
            }
            list.scrollTop = list.scrollHeight;
            return list.scrollHeight - list.scrollTop - list.clientHeight < 1;
          }),
        )
        .toBe(true);
    },
  );
  await screenshot(
    page,
    "agents",
    "/agents",
    (device) => [
      ...frame(device, drain),
      main.getByText(/Sep \d+, \d\d:\d\d [AP]M · Mobius prepares an upgrade/),
      ...queueReasons.map((reason) => main.getByText(reason)),
    ],
    async () => {
      await main
        .getByRole("button", { name: /Ticket #45 Pick the plan limits/ })
        .scrollIntoViewIfNeeded();
    },
  );
  await setQueueReason(page, "Autopilot paused: no task starts", "start_off");
  await screenshot(page, "agents-start-paused", "/agents", (device) => [
    ...frame(device, drain),
    main.getByText(/· Autopilot paused: no task starts/),
  ]);
  await setQueueReason(page, "starts devin", "harness_start");
  await screenshot(page, "agents-harness-start", "/agents", (device) => [
    ...frame(device, drain),
    main.getByText(/· starts devin/),
    main.getByText("starting", { exact: true }),
  ]);
  await screenshot(
    page,
    "chat-agents-harness-start",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, drain),
      chatTray,
      chatEnd,
      page.getByText(/· starts devin/).filter({ visible: true }),
      page.getByText("starting", { exact: true }).filter({ visible: true }),
    ],
    async (device) => {
      if (device === "phone") {
        await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
      }
      await page.getByRole("tab", { name: "Agents" }).filter({ visible: true }).click();
      await page
        .getByText(/· starts devin/)
        .filter({ visible: true })
        .scrollIntoViewIfNeeded();
    },
  );
  await setQueueReason(page, "", "");
  await routeLongNameOfPaused(page);
  await screenshot(
    page,
    "agents-long-badge",
    "/agents",
    (device) => [
      ...frame(device, drain),
      main.getByText("implementer of the shop plans"),
      main.getByText(/^paused until Sep 28, 12:00\sPM$/),
    ],
    async () => {
      await main
        .getByRole("button", { name: /Ticket #45 Pick the plan limits/ })
        .scrollIntoViewIfNeeded();
    },
  );
  await page.unroute("**/api/agents");
  await screenshot(
    page,
    "transcript",
    "/agents",
    (device) => [...frame(device, drain), main.getByText("The plan prices are in cents now.")],
    async () => {
      await main.getByRole("button", { name: /Ticket #41 Add plan model/ }).click();
      await logConnected(page);
    },
  );

  await setQueueReason(page, "waits for a low load", "low_load");
  await screenshot(
    page,
    "transcript-start-check",
    "/agents",
    (device) => [
      ...frame(device, drain),
      main.getByRole("button", { name: "Start the check now" }),
    ],
    async () => {
      await main.getByRole("button", { name: /Ticket #41 Add plan model/ }).click();
      await logConnected(page);
    },
  );
  await setQueueReason(page, "", "");

  await page.route("**/api/agents/*/transcript/events", () => {});
  await screenshot(
    page,
    "transcript-connecting",
    "/agents",
    (device) => [
      ...frame(device, drain),
      main.getByText("Connecting…"),
      main.getByText("The plan prices are in cents now."),
    ],
    () => main.getByRole("button", { name: /Ticket #41 Add plan model/ }).click(),
  );
  await page.unroute("**/api/agents/*/transcript/events");

  await page.setViewportSize(viewports.desktop);
  await shown("Cancel upgrade").click();
  await screenshot(
    page,
    "upgrade",
    "/settings",
    (device) => [
      ...frame(device, release, { upgrade: true }),
      page.getByText("Show the release changes in a modal before the upgrade (#320)"),
    ],
    () => shown("Upgrade v0.1.4").click(),
  );
  const longWord =
    "TestAStopOfATaskGivesItsReasonOnlyToThatTaskAndNotToATaskOfAnotherRepositoryWithTheSameNumber";
  const longChange = `Fix the CI failure of ${longWord} (#1221)`;
  await page.route("/api/release/changes", (route) =>
    route.fulfill({
      json: { data: ["Show the release changes in a modal", longChange, "Fix the memory scroll"] },
    }),
  );
  await screenshot(
    page,
    "upgrade-long-word",
    "/settings",
    (device) => [...frame(device, release, { upgrade: true }), page.getByText(longChange)],
    () => shown("Upgrade v0.1.4").click(),
  );
  await page.unroute("/api/release/changes");
  await page.route("/api/release/changes", () => new Promise(() => {}));
  await screenshot(
    page,
    "upgrade-changes-loading",
    "/settings",
    (device) => [
      ...frame(device, release, { upgrade: true }),
      page.getByRole("dialog").getByText("Mobius reads the changes."),
    ],
    () => shown("Upgrade v0.1.4").click(),
  );
  await page.unroute("/api/release/changes");
  const changesError =
    "TypeError: FetchEvent.respondWith received an error: TypeError: Failed to fetch while the connection of the phone was weak and the service worker could not read /api/release/changes";
  await page.route("/api/release/changes", (route) =>
    route.fulfill({ status: 500, json: { error: changesError } }),
  );
  await screenshot(
    page,
    "upgrade-changes-error",
    "/settings",
    (device) => [
      ...frame(device, release, { upgrade: true }),
      page.getByRole("dialog").getByText(changesError),
    ],
    () => shown("Upgrade v0.1.4").click(),
  );
  await page.unroute("/api/release/changes");
  await page.route("/ui-version", (route) => route.fulfill({ body: "a new build" }));
  await screenshot(page, "new-version", "/settings", (device) => [
    ...frame(device, release, { upgrade: true }),
    shown("New version"),
  ]);
  await page.unroute("/ui-version");
  await routeUpgrade(page, retryUpgrade);
  await screenshot(page, "upgrade-retry", "/settings", (device) => [
    ...frame(device, shown("Cancel upgrade"), { upgrade: true }),
    page.getByText("Try 3 failed. Upgrade tries again in 40 s").filter({ visible: true }),
    page.getByText(retryFailure).filter({ visible: true }),
  ]);
  await page.unroute(upgradeRoute);

  await screenshot(page, "settings", "/settings", (device) => [
    ...frame(device, release, { upgrade: true }),
    main.getByRole("link", { name: "Devices" }),
    main.getByRole("link", { name: "MCP servers" }),
    main.getByText("All on", { exact: true }),
    main.getByText("v0.1.0", { exact: true }),
    main.getByText("v0.1.3", { exact: true }),
  ]);
  await screenshot(page, "settings-switches", "/settings/switches", (device) => [
    ...frame(device, release),
    ...["Start", "Merge", "Repairs"].map((name) => main.getByRole("switch", { name })),
    main.getByText("Mobius starts the tasks of CI breaks, check timeouts and CI failures."),
  ]);
  // The held work comes after the switch is off, because turning a switch on deletes the held work of the switch.
  await turnOff(page, "start", [38, 39, 45]);
  await turnOff(page, "merge", [42]);
  await screenshot(page, "settings-switches-off", "/settings", (device) => [
    ...frame(device, release, { upgrade: true }),
    page.getByText(lines.start, { exact: true }),
    page.getByText(lines.merge, { exact: true }),
    page.getByRole("button", { name: "3 held" }),
    page.getByRole("button", { name: "1 held" }),
    main.getByText("Start off, Merge off", { exact: true }),
  ]);
  await screenshot(
    page,
    "paused-held",
    "/settings",
    (device) => [
      ...frame(device, release, { upgrade: true }),
      page.getByRole("dialog", { name: lines.start }).getByText("#38 Show the plan prices"),
      page.getByRole("dialog", { name: lines.start }).getByText("#39 Send the plan receipts"),
      page.getByRole("dialog", { name: lines.start }).getByText("#45 Pick the plan limits"),
    ],
    () => page.getByRole("button", { name: "3 held" }).click(),
  );
  await turnAllOn(page);
  await screenshot(
    page,
    "settings-switches-error",
    "/settings",
    (device) => [
      ...frame(device, release, { upgrade: true }),
      main.getByText("All on", { exact: true }),
      main.getByRole("link", { name: /^Switches/ }).getByText("Error", { exact: true }),
    ],
    async () => {
      await page.goto("/settings/switches");
      await page.route(
        "**/api/switches/start",
        (route) => route.fulfill({ status: 500, json: { error: "The switch did not change." } }),
        { times: 1 },
      );
      const toggle = main.getByRole("switch", { name: "Start" });
      await expect(toggle).toBeChecked();
      const failed = page.waitForResponse(
        (res) => res.url().endsWith("/api/switches/start") && res.request().method() === "PUT",
      );
      await toggle.click();
      await failed;
      await expect(main.getByText("The switch did not change.")).toBeVisible();
      await page.getByRole("button", { name: "Back" }).filter({ visible: true }).click();
      await expect(page).toHaveURL("/settings");
      await page.unroute("**/api/switches/start");
    },
  );
  await screenshot(
    page,
    "organizations",
    "/workstreams",
    (device) => [
      ...frame(device, release, { organizations: true }),
      page.getByRole("menuitemradio", { name: "plants" }),
    ],
    () => page.getByRole("button", { name: "owner" }).click(),
  );
  await screenshot(page, "github", "/github", (device) => [
    ...frame(device, release),
    main.getByText("plants/garden"),
  ]);
  await screenshot(page, "devices", "/devices", (device) => [
    ...frame(device, release),
    main.getByText("This device"),
  ]);
  const logOut = main
    .getByRole("listitem")
    .filter({ hasText: "This device" })
    .getByRole("button", { name: "Log out" });
  // The route holds the request until the screenshot is done, and then it answers with an error, so the server keeps
  // the login.
  let endLogOut!: () => void;
  await screenshot(
    page,
    "devices-log-out",
    "/devices",
    (device) => [...frame(device, release), logOut.locator('[data-slot="spinner"]')],
    async () => {
      const ends = new Promise<void>((resolve) => (endLogOut = resolve));
      await page.route("**/api/devices/*", async (route) => {
        await ends;
        await route.fulfill({ status: 500, json: { error: "The server failed." } });
      });
      await logOut.click();
    },
    async () => {
      endLogOut();
      await expect(logOut).toBeEnabled();
      await page.unroute("**/api/devices/*");
    },
  );
  // An open sheet hides the page behind it from the accessibility tree.
  const roleRow = (name: string) =>
    page.getByRole("button", { name: new RegExp(`^${name}`), includeHidden: true });
  const roleSheet = page.getByRole("dialog", { name: "Reviewer" });
  const pickRole = async (label: string, value: string) => {
    await roleSheet.getByLabel(label, { exact: true }).click();
    await page.getByRole("menuitemradio", { name: value, exact: true }).click();
  };
  const openReviewer = async () => {
    await roleRow("Reviewer").click();
    await expect(roleSheet.getByLabel("Effort", { exact: true })).toBeVisible();
    await expect(roleSheet.getByRole("button", { name: "Save" })).toBeEnabled();
  };
  const writeRole = (method: "PUT" | "DELETE") =>
    page.waitForResponse(
      (res) => res.url().endsWith("/api/roles/judge") && res.request().method() === method,
    );
  await screenshot(page, "roles", "/settings/roles", (device) => [
    ...frame(device, release),
    roleRow("Lead"),
    roleRow("Diagnoser"),
  ]);
  await screenshot(
    page,
    "roles-sheet",
    "/settings/roles",
    (device) => [
      ...frame(device, release),
      roleSheet.getByRole("button", { name: "Save" }),
      roleSheet.getByLabel("Effort", { exact: true }),
    ],
    openReviewer,
  );
  await screenshot(
    page,
    "roles-model-list",
    "/settings/roles",
    (device) => [
      ...frame(device, release),
      page.getByRole("menuitemradio", { name: "sonnet", exact: true }),
      page.getByRole("menuitemradio", { name: "gemini-3-pro", exact: true }),
    ],
    async () => {
      await openReviewer();
      await roleSheet.getByLabel("Model", { exact: true }).click();
    },
  );
  const researcherSheet = page.getByRole("dialog", { name: "Researcher" });
  await screenshot(
    page,
    "roles-antigravity-effort-list",
    "/settings/roles",
    (device) => [
      ...frame(device, release),
      researcherSheet.getByLabel("Model", { exact: true }),
      page.getByRole("menuitemradio", { name: "low", exact: true }),
      page.getByRole("menuitemradio", { name: "high", exact: true }),
    ],
    async () => {
      await roleRow("Researcher").click();
      await expect(researcherSheet.getByLabel("Harness", { exact: true })).toHaveText(
        "antigravity",
      );
      await expect(researcherSheet.getByLabel("Model", { exact: true })).toHaveText("gemini-3-pro");
      await expect(researcherSheet.getByRole("button", { name: "Save" })).toBeEnabled();
      await researcherSheet.getByLabel("Effort", { exact: true }).click();
      await expect(page.getByRole("menuitemradio")).toHaveText(["low", "medium", "high"]);
    },
  );
  await screenshot(
    page,
    "roles-refused",
    "/settings/roles",
    (device) => [
      ...frame(device, release),
      roleSheet.getByText("roles.reviewer.model: must not be empty"),
    ],
    async () => {
      await openReviewer();
      await pickRole("Harness", "dsh");
      const refused = page.waitForResponse(
        (res) => res.url().endsWith("/api/roles/reviewer") && res.request().method() === "PUT",
      );
      await roleSheet.getByRole("button", { name: "Save" }).click();
      expect((await refused).status()).toBe(422);
      await page.mouse.move(0, 0);
    },
  );
  await page.goto("/settings/roles");
  await roleRow("Judge").click();
  const judgeSheet = page.getByRole("dialog", { name: "Judge" });
  await expect(judgeSheet.getByLabel("Effort", { exact: true })).toBeVisible();
  await judgeSheet.getByLabel("Model", { exact: true }).click();
  await page.getByRole("menuitemradio", { name: "sonnet", exact: true }).click();
  const judgeSaved = writeRole("PUT");
  await judgeSheet.getByRole("button", { name: "Save" }).click();
  expect((await judgeSaved).ok()).toBe(true);
  await expect(judgeSheet).toBeHidden();
  await screenshot(page, "roles-ui", "/settings/roles", (device) => [
    ...frame(device, release),
    roleRow("Judge").getByText("sonnet"),
    roleRow("Judge").getByText("UI", { exact: true }),
  ]);
  await roleRow("Judge").click();
  const judgeReset = writeRole("DELETE");
  await judgeSheet.getByRole("button", { name: "Reset" }).click();
  expect((await judgeReset).ok()).toBe(true);
  await expect(roleRow("Judge").getByText("haiku")).toBeVisible();
  await screenshot(
    page,
    "roles-context-sheet",
    "/settings/roles",
    (device) => [
      ...frame(device, release),
      roleSheet.getByLabel("Context", { exact: true }),
      roleSheet.getByText("tokens", { exact: true }),
    ],
    async () => {
      await openReviewer();
      await roleSheet.getByLabel("Context", { exact: true }).fill("200000");
      await expect(roleSheet.getByLabel("Context", { exact: true })).toHaveValue("200000");
    },
  );
  const leadSheet = page.getByRole("dialog", { name: "Lead" });
  await screenshot(
    page,
    "roles-context",
    "/settings/roles",
    (device) => [...frame(device, release), roleRow("Lead").getByText("200k", { exact: true })],
    async () => {
      await roleRow("Lead").click();
      await leadSheet.getByLabel("Context", { exact: true }).fill("200000");
      const saved = page.waitForResponse(
        (res) => res.url().endsWith("/api/roles/lead") && res.request().method() === "PUT",
      );
      await leadSheet.getByRole("button", { name: "Save" }).click();
      expect((await saved).ok()).toBe(true);
      await expect(leadSheet).toBeHidden();
    },
    async () => {
      await roleRow("Lead").click();
      const reset = page.waitForResponse(
        (res) => res.url().endsWith("/api/roles/lead") && res.request().method() === "DELETE",
      );
      await leadSheet.getByRole("button", { name: "Reset" }).click();
      expect((await reset).ok()).toBe(true);
      await expect(leadSheet).toBeHidden();
    },
  );
  const implementerSheet = page.getByRole("dialog", { name: "Implementer" });
  await screenshot(
    page,
    "roles-context-none",
    "/settings/roles",
    (device) => [
      ...frame(device, release),
      implementerSheet.getByLabel("Context", { exact: true }),
      implementerSheet.getByText("This Harness has no context limit."),
    ],
    async () => {
      await roleRow("Implementer").click();
      await expect(implementerSheet.getByLabel("Context", { exact: true })).toBeDisabled();
    },
  );
  const operatorSheet = page.getByRole("dialog", { name: "Operator" });
  await screenshot(
    page,
    "roles-operator-sheet",
    "/settings/roles",
    (device) => [
      ...frame(device, release),
      operatorSheet.getByText(
        "Does work outside code for one Workstream, through the MCP servers of the Workstream, and reports to the Lead.",
      ),
    ],
    async () => {
      await roleRow("Operator").click();
      await expect(operatorSheet).toHaveAccessibleDescription(
        "Does work outside code for one Workstream, through the MCP servers of the Workstream, and reports to the Lead.",
      );
    },
  );
  await screenshot(
    page,
    "roles-implementer",
    "/settings/roles",
    (device) => [
      ...frame(device, release),
      implementerSheet.getByRole("button", { name: "Add binding" }),
      implementerSheet.getByRole("button", { name: "Save" }),
    ],
    async () => {
      await roleRow("Implementer").click();
      await expect(implementerSheet.getByRole("tab")).toHaveCount(1);
    },
  );
  const secondBinding = await page.evaluate(async () => {
    const response = await fetch("/api/roles/implementer/bindings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        harness: "claude-code",
        model: "sonnet",
        effort: "high",
        context: 0,
        max: 2,
      }),
    });
    const body = await response.json();
    return { status: response.status, id: body.data.moreBindings.at(-1).id as number };
  });
  expect(secondBinding.status).toBe(200);
  await screenshot(
    page,
    "roles-implementer-two",
    "/settings/roles",
    (device) => [
      ...frame(device, release),
      implementerSheet.getByRole("tab", { name: "claude-code · sonnet", selected: true }),
      implementerSheet.getByRole("button", { name: "Remove" }),
      implementerSheet.getByRole("button", { name: "Save" }),
    ],
    async () => {
      await roleRow("Implementer").click();
      await implementerSheet.getByRole("tab", { name: "claude-code · sonnet" }).click();
      await expect(implementerSheet.getByLabel("Max", { exact: true })).toHaveValue("2");
    },
  );
  await screenshot(
    page,
    "roles-implementer-new",
    "/settings/roles",
    (device) => [
      ...frame(device, release),
      implementerSheet.getByRole("tab", { selected: true }),
      implementerSheet.getByRole("button", { name: "Remove" }),
      implementerSheet.getByRole("button", { name: "Save" }),
      () => expect(implementerSheet.getByRole("tab")).toHaveCount(3),
    ],
    async () => {
      await roleRow("Implementer").click();
      await implementerSheet.getByRole("button", { name: "Add binding" }).click();
      await expect(implementerSheet.getByRole("tab").last()).toHaveAttribute(
        "aria-selected",
        "true",
      );
    },
  );
  const thirdBinding = await page.evaluate(async () => {
    const response = await fetch("/api/roles/implementer/bindings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        harness: "claude-code",
        model: "haiku",
        effort: "low",
        context: 0,
        max: 2,
      }),
    });
    const body = await response.json();
    return { status: response.status, id: body.data.moreBindings.at(-1).id as number };
  });
  expect(thirdBinding.status).toBe(200);
  await screenshot(
    page,
    "roles-implementer-three",
    "/settings/roles",
    (device) => [
      ...frame(device, release),
      implementerSheet.getByRole("tab", { name: "claude-code · haiku", selected: true }),
      implementerSheet.getByRole("button", { name: "Add binding" }),
      implementerSheet.getByRole("button", { name: "Remove" }),
      implementerSheet.getByRole("button", { name: "Save" }),
      () => expect(implementerSheet.getByRole("tab")).toHaveCount(3),
    ],
    async () => {
      await roleRow("Implementer").click();
      await implementerSheet.getByRole("tab", { name: "claude-code · haiku" }).click();
      await expect(implementerSheet.getByLabel("Max", { exact: true })).toHaveValue("2");
    },
  );
  const thirdBindingRemoved = await page.evaluate(
    (id) =>
      fetch(`/api/roles/implementer/bindings/${id}`, { method: "DELETE" }).then(
        (response) => response.status,
      ),
    thirdBinding.id,
  );
  expect(thirdBindingRemoved).toBe(200);
  await screenshot(page, "roles-two-bindings", "/settings/roles", (device) => [
    ...frame(device, release),
    roleRow("Implementer").getByText("claude-code", { exact: true }),
    roleRow("Implementer").getByText("sonnet", { exact: true }),
  ]);
  await screenshot(
    page,
    "roles-binding-saved",
    "/settings/roles",
    (device) => [
      ...frame(device, release),
      roleRow("Implementer").getByText("claude-code", { exact: true }),
      roleRow("Implementer").getByText("sonnet", { exact: true }),
      roleRow("Implementer").getByText("max 3", { exact: true }),
      () => expect(implementerSheet).toBeHidden(),
    ],
    async () => {
      await roleRow("Implementer").click();
      await implementerSheet.getByRole("tab", { name: "claude-code · sonnet" }).click();
      await implementerSheet.getByLabel("Max", { exact: true }).fill("3");
      const saved = page.waitForResponse(
        (res) =>
          res.url().endsWith(`/api/roles/implementer/bindings/${secondBinding.id}`) &&
          res.request().method() === "PUT",
      );
      await implementerSheet.getByRole("button", { name: "Save" }).click();
      expect((await saved).ok()).toBe(true);
      await expect(implementerSheet).toBeHidden();
    },
    async () => {
      const restored = await page.evaluate(
        (id) =>
          fetch(`/api/roles/implementer/bindings/${id}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              harness: "claude-code",
              model: "sonnet",
              effort: "high",
              context: 0,
              max: 2,
            }),
          }).then((response) => response.status),
        secondBinding.id,
      );
      expect(restored).toBe(200);
    },
  );
  const secondBindingRemoved = await page.evaluate(
    (id) =>
      fetch(`/api/roles/implementer/bindings/${id}`, { method: "DELETE" }).then(
        (response) => response.status,
      ),
    secondBinding.id,
  );
  expect(secondBindingRemoved).toBe(200);
  // The organization has no MCP server until the next step routes the list.
  await screenshot(page, "mcp-servers-none", "/settings/mcp-servers", (device) => [
    ...frame(device, release),
    main.getByText("No MCP servers."),
    main.getByRole("button", { name: "Add a server" }),
  ]);
  await page.route("**/api/organizations/*/mcp-servers", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({
          json: {
            data: [
              {
                id: 1,
                name: "makeadir",
                kind: "http",
                url: "https://mcp.makeadir.com",
                headers: [{ name: "Authorization" }],
                command: "",
                args: [],
                env: [],
                oauth: "reconnect",
                oauthReason: "The refresh token expired.",
              },
              {
                id: 2,
                name: "search",
                kind: "stdio",
                url: "",
                headers: [],
                command: "npx",
                args: ["-y", "@acme/search-mcp"],
                env: [{ name: "API_KEY" }],
                oauth: "none",
                oauthReason: "",
              },
            ],
          },
        })
      : route.fallback(),
  );
  const mcpRow = (name: string) =>
    main
      .getByRole("listitem")
      .filter({ has: page.getByRole("button", { name: "Edit" }), hasText: name });
  const mcpDialog = (title: string) => page.getByRole("dialog", { name: title });
  await screenshot(page, "mcp-servers", "/settings/mcp-servers", (device) => [
    ...frame(device, release),
    mcpRow("makeadir").getByText("Reconnect", { exact: true }),
    mcpRow("makeadir").getByText("Authorization ••••••"),
    mcpRow("search").getByText("npx -y @acme/search-mcp"),
    mcpRow("search").getByText("API_KEY ••••••"),
    main.getByRole("button", { name: "Add a server" }),
  ]);
  await screenshot(
    page,
    "mcp-servers-http-sheet",
    "/settings/mcp-servers",
    (device) => [
      ...frame(device, release),
      mcpDialog("Edit makeadir").getByText("Needs a new Connect: The refresh token expired."),
      mcpDialog("Edit makeadir").getByRole("button", { name: "Disconnect" }),
      mcpDialog("Edit makeadir").getByRole("button", { name: "Save" }),
    ],
    () => mcpRow("makeadir").getByRole("button", { name: "Edit" }).click(),
  );
  await screenshot(
    page,
    "mcp-servers-stdio-sheet",
    "/settings/mcp-servers",
    (device) => [
      ...frame(device, release),
      mcpDialog("Edit search").getByLabel("Arguments"),
      mcpDialog("Edit search").getByLabel("Value of variable 1"),
      mcpDialog("Edit search").getByRole("button", { name: "Save" }),
    ],
    () => mcpRow("search").getByRole("button", { name: "Edit" }).click(),
  );
  await page.unroute("**/api/organizations/*/mcp-servers");
  const voiceSection = (title: string) =>
    main.locator("section").filter({ has: page.getByRole("heading", { name: title }) });
  const voiceSearch = page.getByLabel("Search languages");
  const saveVoice = async (click: () => Promise<void>) => {
    const saved = page.waitForResponse(
      (res) => res.url().endsWith("/api/voice/language") && res.request().method() === "PUT",
    );
    await click();
    return saved;
  };
  const voiceLoaded = () =>
    expect(voiceSection("Suggested").getByRole("button").first()).toBeVisible();
  await screenshot(page, "voice", "/settings/voice", (device) => [
    ...frame(device, release),
    voiceSection("Suggested").locator('button[aria-current="true"]').getByText("English"),
    voiceSection("All languages").getByRole("button", { name: "Afrikaans" }),
  ]);
  await screenshot(
    page,
    "voice-selected",
    "/settings/voice",
    (device) => [
      ...frame(device, release),
      voiceSection("Suggested").locator('button[aria-current="true"]').getByText("German"),
    ],
    async () => {
      await voiceLoaded();
      await voiceSearch.fill("ger");
      const saved = await saveVoice(() => main.getByRole("button", { name: "German" }).click());
      expect((await saved).ok()).toBe(true);
      await voiceSearch.fill("");
      await page.mouse.move(0, 0);
    },
    async () => {
      const saved = await saveVoice(() =>
        voiceSection("Suggested").getByRole("button", { name: "English" }).click(),
      );
      expect((await saved).ok()).toBe(true);
    },
  );
  await screenshot(
    page,
    "voice-search",
    "/settings/voice",
    (device) => [...frame(device, release), main.getByRole("button", { name: "German" })],
    async () => {
      await voiceLoaded();
      await voiceSearch.fill("ger");
    },
  );
  await screenshot(
    page,
    "voice-error",
    "/settings/voice",
    (device) => [
      ...frame(device, release),
      page.getByText("Mobius could not save the language: database is locked."),
    ],
    async () => {
      await page.route("**/api/voice/language", (route) =>
        route.request().method() === "PUT"
          ? route.fulfill({ status: 500, json: { error: "database is locked" } })
          : route.continue(),
      );
      await voiceLoaded();
      const saved = await saveVoice(() =>
        voiceSection("Suggested").getByRole("button", { name: "Detect automatically" }).click(),
      );
      expect((await saved).status()).toBe(500);
      await page.mouse.move(0, 0);
    },
    () => page.unroute("**/api/voice/language"),
  );
  await screenshot(page, "checkup", "/settings/checkup", (device) => [
    ...frame(device, release),
    main.getByRole("link", { name: "Tools" }).getByText("needs you"),
    main.getByRole("heading", { name: "owner", exact: true }),
    main.getByRole("heading", { name: "plants", exact: true }),
    main.getByText("needs you").nth(3),
    main
      .locator("section")
      .filter({ hasText: "plants" })
      .getByRole("link", { name: "Workstreams" })
      .getByText("needs you"),
  ]);
  await screenshot(page, "checkup-tools", "/settings/checkup/tools", (device) => [
    ...frame(device, release),
    main.getByText("2.1.284 (Claude Code) · newest 2.1.300"),
    main.getByText("0.2.1-rc.4 · newest 0.2.1-rc.5"),
    main.getByText(/^paused until Sep 28, 12:00\sPM$/),
  ]);
  const nodeTool = {
    name: "dsh",
    harness: "dsh",
    path: "/Users/owner/.local/state/fnm_multishells/1234/bin/dsh",
    version: "0.2.1-rc.4",
    status: "",
    newest: "0.2.1-rc.5",
    outdated: true,
    required: true,
    package: "@deepseek-ai/dsh",
    autoUpgrade: false,
  };
  const npmError = [
    "npm ERR! code EACCES",
    "npm ERR! syscall mkdir",
    "npm ERR! path /usr/local/lib/node_modules/@deepseek-ai",
    ...Array.from({ length: 30 }, (_, index) => `npm ERR! at line ${index + 1} of the log`),
  ].join("\n");
  await page.route("**/api/checkup/tools", (route) =>
    route.fulfill({ json: { data: [nodeTool] } }),
  );
  await screenshot(
    page,
    "checkup-tools-upgrade",
    "/settings/checkup/tools",
    (device) => [
      ...frame(device, release),
      page.getByRole("dialog").getByText("Installed: 0.2.1-rc.4"),
      page.getByRole("dialog").getByText("Newest: 0.2.1-rc.5"),
      page.getByRole("switch", { name: "Auto-upgrade" }),
    ],
    async () => {
      await main.getByRole("button", { name: /dsh/ }).click();
    },
  );
  await page.route("**/api/checkup/tools/upgrade", (route) =>
    route.fulfill({ status: 409, json: { error: npmError } }),
  );
  await screenshot(
    page,
    "checkup-tools-upgrade-error",
    "/settings/checkup/tools",
    (device) => [
      ...frame(device, release),
      page.getByRole("dialog").getByRole("heading", { name: "dsh" }),
      page.getByRole("dialog").getByText("npm ERR! code EACCES"),
      page.getByRole("dialog").getByRole("button", { name: "Upgrade" }),
      page.getByRole("switch", { name: "Auto-upgrade" }),
      () =>
        expect
          .poll(() =>
            page
              .getByRole("dialog")
              .getByRole("button", { name: "Upgrade" })
              .evaluate((button) => button.matches(":hover")),
          )
          .toBe(false),
      () =>
        expect
          .poll(() =>
            page
              .getByRole("dialog")
              .getByRole("button", { name: "Upgrade" })
              .evaluate((button) => getComputedStyle(button).backgroundColor),
          )
          .toBe("oklch(0.205 0 0)"),
    ],
    async () => {
      await main.getByRole("button", { name: /dsh/ }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Upgrade" }).click();
      await page.mouse.move(0, 0);
    },
  );
  await page.unroute("**/api/checkup/tools");
  await page.unroute("**/api/checkup/tools/upgrade");
  await page.route("**/api/checkup/tools", (route) =>
    route.fulfill({ json: { data: [{ ...nodeTool, autoUpgrade: true }] } }),
  );
  await screenshot(
    page,
    "checkup-tools-auto-upgrade",
    "/settings/checkup/tools",
    (device) => [
      ...frame(device, release),
      page.getByRole("dialog").getByText("Installed: 0.2.1-rc.4"),
      page.getByRole("switch", { name: "Auto-upgrade" }),
    ],
    async () => {
      await main.getByRole("button", { name: /dsh/ }).click();
      await expect(page.getByRole("switch", { name: "Auto-upgrade" })).toHaveAttribute(
        "aria-checked",
        "true",
      );
    },
  );
  await page.unroute("**/api/checkup/tools");
  await screenshot(page, "checkup-permissions", "/settings/checkup/owner/permissions", (device) => [
    ...frame(device, release),
    main.getByText("workflows: write"),
  ]);
  await screenshot(page, "checkup-labels", "/settings/checkup/owner/labels", (device) => [
    ...frame(device, release),
    main.getByText("wrong color: #ededed"),
  ]);
  await screenshot(
    page,
    "checkup-workstreams",
    "/settings/checkup/plants/workstreams",
    (device) => [
      ...frame(device, release),
      main.getByRole("heading", { name: "plants", exact: true }),
      main.getByText("Issue repository", { exact: true }),
      main.getByText("plants/garden", { exact: true }),
      main.getByText("Maintenance Workstream", { exact: true }),
      main.getByText("Skills Workstream", { exact: true }),
    ],
  );
  const noIssueRepository = {
    issueRepository: "",
    issueRepositoryError:
      'Mobius needs the issue repository of plants. Select it on the Checkup page "Workstreams", or set organizations.plants.issue_repository in config.toml.',
    issueRepositorySource: "none",
    maintenanceWorkstream: 0,
    skillsWorkstream: 0,
    skillsWorkstreamRepository: "",
  };
  await page.route(isCheckup, checkupOf(noIssueRepository));
  await screenshot(
    page,
    "checkup-workstreams-none",
    "/settings/checkup/plants/workstreams",
    (device) => [
      ...frame(device, release),
      main.getByText("Mobius needs the issue repository of plants.", { exact: false }),
      main.getByRole("button", { name: "Issue repository None", exact: true }),
    ],
  );
  await screenshot(
    page,
    "checkup-workstreams-picker",
    "/settings/checkup/plants/workstreams",
    (device) => [
      ...frame(device, release),
      page.getByRole("dialog").getByRole("radio", { name: "plants/garden" }),
      page.getByRole("dialog").getByRole("radio", { name: "plants/mobius-skills" }),
      page.getByRole("dialog").getByRole("button", { name: "Save" }),
    ],
    async () => {
      await main.getByRole("button", { name: "Issue repository None", exact: true }).click();
      await page.getByRole("dialog").getByRole("radio", { name: "plants/garden" }).click();
      await page.mouse.move(0, 0);
    },
  );
  await page.unroute(isCheckup);
  await page.route(
    isCheckup,
    checkupOf({
      issueRepositorySource: "choice",
      maintenanceWorkstream: 0,
      skillRepository: "",
      skillsWorkstream: 0,
      skillsWorkstreamRepository: "",
    }),
  );
  await screenshot(
    page,
    "checkup-workstreams-no-skill-repository",
    "/settings/checkup/plants/workstreams",
    (device) => [
      ...frame(device, release),
      main.getByText("Create plants/mobius-skills and give the Mobius App access to it."),
      main.getByRole("link", { name: "Open GitHub" }),
    ],
  );
  await page.unroute(isCheckup);
  await screenshot(page, "memory-repositories", "/settings/memory", (device) => [
    ...frame(device, release),
    main.getByRole("link", { name: "owner/shop" }),
  ]);
  await screenshot(page, "memory-files", "/settings/memory/owner/shop", (device) => [
    ...frame(device, release),
    page.getByText("Memory of owner/shop").filter({ visible: true }),
    main.getByRole("link", { name: /Implementer/ }),
    main.getByText("2 lines").first(),
    main.getByText("Empty").first(),
  ]);
  await screenshot(page, "memory", "/settings/memory/owner/shop/shared", (device) => [
    ...frame(device, release),
    page.getByText("Shared · owner/shop").filter({ visible: true }),
    main.locator("ins", { hasText: "and each push" }),
    main.locator("del", { hasText: "fix round" }),
    main.locator("ins", { hasText: "Write each message in Simplified Technical English." }),
    main.locator("ins", { hasText: "Wait for a condition with testkit.WaitFor." }),
    main.getByText("A later version changed this part. Edit the file.").first(),
    main.getByText("Add: three fix rounds repeated the same wait with a fixed sleep in tests"),
  ]);
  await screenshot(page, "memory-role", "/settings/memory/owner/shop/implementer", (device) => [
    ...frame(device, release),
    page.getByText("Implementer · owner/shop").filter({ visible: true }),
    main.getByText("Use pnpm for the frontend.").first(),
    main.getByRole("heading", { name: "History" }),
  ]);
  const changedVersion = main
    .getByRole("heading", { name: "History" })
    .locator("xpath=following-sibling::ul/li")
    .filter({ hasText: "Change: the long line names the edit of a test" });
  await screenshot(
    page,
    "memory-diff",
    "/settings/memory/owner/shop/shared",
    (device) => [
      ...frame(device, release),
      changedVersion.locator("del", { hasText: "fix round" }),
    ],
    async () => {
      await expect(changedVersion.locator("ins", { hasText: "Implementer" })).toBeVisible();
      await changedVersion.evaluate((el) => el.scrollIntoView({ block: "start" }));
    },
  );
  const memoryDialog = page.getByRole("dialog", {
    name: "Edit Shared · owner/shop",
    includeHidden: true,
  });
  const memoryDiscard = page.getByRole("dialog", { name: "Discard your changes?" });
  const openMemoryEdit = async () => {
    await main.getByRole("button", { name: "Edit" }).click();
    await expect(memoryDialog.getByLabel("Memory text")).toBeEditable();
  };
  const tooLong = async () => {
    await openMemoryEdit();
    await memoryDialog.getByLabel("Memory text").fill("Water the roses.\n".repeat(201));
    await memoryDialog.getByRole("button", { name: "Save" }).click();
    await expect(memoryDialog.getByText("the maximum is 200")).toBeVisible();
    // The error row shrinks the field, and the offset that the field keeps from before can differ by one pixel.
    await memoryDialog.getByLabel("Memory text").evaluate((field) => {
      field.scrollTop = field.scrollHeight;
    });
  };
  await screenshot(
    page,
    "memory-edit",
    "/settings/memory/owner/shop/shared",
    (device) => [
      ...frame(device, release),
      memoryDialog.getByRole("button", { name: "Save" }),
      memoryDialog.getByText("Run make fmt before each commit and each push.").first(),
    ],
    openMemoryEdit,
  );
  await screenshot(
    page,
    "memory-edit-error",
    "/settings/memory/owner/shop/shared",
    (device) => [...frame(device, release), memoryDialog.getByText("the maximum is 200")],
    tooLong,
  );
  await screenshot(
    page,
    "memory-edit-discard",
    "/settings/memory/owner/shop/shared",
    (device) => [
      ...frame(device, release),
      memoryDiscard.getByRole("button", { name: "Keep editing" }),
      memoryDiscard.getByRole("button", { name: "Discard" }),
      // The pointer stays on Cancel. The browser removes the hover state after the overlay covers the button.
      () =>
        expect
          .poll(() =>
            memoryDialog
              .getByRole("button", { name: "Cancel", includeHidden: true })
              .evaluate((button) => button.matches(":hover")),
          )
          .toBe(false),
    ],
    async () => {
      await openMemoryEdit();
      const field = memoryDialog.getByLabel("Memory text");
      await field.fill(`${await field.inputValue()}Water the roses.\n`);
      await memoryDialog.getByRole("button", { name: "Cancel" }).click();
    },
    async () => {
      await memoryDiscard.getByRole("button", { name: "Discard" }).click();
      await expect(memoryDialog).toBeHidden();
    },
  );
  const legendSettled = async () => {
    await expect(page.locator('[data-slot="chart-legend"]')).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
  };
  const usageDays = ["Oct 9", "Oct 10", "Oct 11", "Oct 12", "Oct 13", "Oct 14", "Oct 15"];
  // The 7 days that end on the fixed date have the turns of three models in two repositories. devin has no cost.
  await screenshot(
    page,
    "usage",
    "/usage?group=%5B%22model%22%5D",
    (device) => [
      ...frame(device, release),
      main.getByRole("tab", { name: "Cost", selected: true }),
      main.getByRole("row", { name: /opus \d 23,000 6,400 330,000 37,000 \$5\.55$/ }),
      main.getByRole("row", { name: /swe-1\.5 3 .* —$/ }),
      main.locator('[data-slot="chart-bar"]').first(),
      ...usageDays.map((day) => main.getByText(day, { exact: true })),
    ],
    legendSettled,
  );
  await screenshot(
    page,
    "usage-model-effort",
    "/usage?group=%5B%22model%22%2C%22effort%22%5D",
    (device) => [
      ...frame(device, release),
      main.getByRole("columnheader", { name: "Model · Effort" }),
      main.getByRole("rowheader", { name: "opus · medium", exact: true }),
      main.getByRole("rowheader", { name: "sonnet · high", exact: true }),
      main.getByRole("rowheader", { name: "sonnet · low", exact: true }),
      main.getByRole("rowheader", { name: "swe-1.5 · —", exact: true }),
      main.locator('[data-slot="chart-bar"]').first(),
      ...usageDays.map((day) => main.getByText(day, { exact: true })),
    ],
    legendSettled,
  );
  await screenshot(
    page,
    "usage-tokens",
    "/usage?tab=tokens&group=%5B%22harness%22%5D&role=%5B%22implementer%22%5D",
    (device) => [
      ...frame(device, release),
      main.getByRole("tab", { name: "Tokens", selected: true }),
      main.getByRole("row", { name: /devin 3 412K of 1M 254K 49,000 12,100 156,000 17,000 —$/ }),
      main.locator('[data-slot="chart-bar"]').first(),
      ...usageDays.map((day) => main.getByText(day, { exact: true })),
    ],
  );
  const usageContextRows = [
    /^implementer 4 412K of 1M 229K/,
    /^lead_chat 1 95K of 200K 95K/,
    /^reviewer 2 412K of 1M 296K/,
  ];
  await screenshot(
    page,
    "usage-context",
    "/usage?tab=tokens&group=%5B%22role%22%5D",
    (device) => [
      ...frame(device, release),
      main.getByRole("tab", { name: "Tokens", selected: true }),
      main.getByRole("columnheader", { name: "Largest context" }),
      main.getByRole("columnheader", { name: "Mean context" }),
      ...usageContextRows.map((name) => main.getByRole("row", { name })),
    ],
    async () => {
      await legendSettled();
      await expect(main.getByRole("row", { name: usageContextRows[2] })).toBeVisible();
      await main
        .getByRole("table")
        .evaluate((table) => table.scrollIntoView({ block: "center", inline: "start" }));
    },
  );
  // The engine writes the times of its own steps and states at the real time, which can be in the 7 days.
  expect((await page.request.post("/e2e/times/fix")).ok()).toBe(true);
  // The totals of the tab "Times" fill the first screen, so a second screenshot shows the chart and the table.
  const timesReady = (device: string) => [
    ...frame(device, release),
    main.getByRole("tab", { name: "Times", selected: true }),
    main.getByRole("row", { name: /devin Step: check 3 29m 50s 9m 57s$/ }),
    main.locator('[data-slot="chart-bar"]').first(),
    ...usageDays.map((day) => main.getByText(day, { exact: true })),
  ];
  const timesPath = "/usage?tab=times&group=%5B%22harness%22%5D&stat=step:check";
  await screenshot(page, "usage-times", timesPath, timesReady);
  await screenshot(page, "usage-times-chart", timesPath, timesReady, async () => {
    await main.locator('[data-slot="chart"]').scrollIntoViewIfNeeded();
  });
  const skillsFrame = (device: string) => [
    ...frame(device, release),
    main.getByRole("tab", { name: "Skills", selected: true }),
  ];
  await screenshot(page, "usage-skills", "/usage?tab=skills", (device) => [
    ...skillsFrame(device),
    main.getByRole("row", { name: /^mobius-local-state Mobius 5 4 4$/ }),
    main.getByRole("row", { name: /^write-issue Mobius 0 4 0$/ }),
    main.getByRole("row", { name: /^commit Harness 3 — 2$/ }),
    main.getByRole("row", { name: /^frontend-design Harness 2 — 2$/ }),
  ]);
  await screenshot(
    page,
    "usage-skills-role",
    "/usage?tab=skills&group=%5B%22role%22%5D",
    (device) => [
      ...skillsFrame(device),
      main.getByRole("columnheader", { name: "Role" }),
      main.getByRole("row", { name: /^mobius-local-state Mobius lead_chat 3 2 2$/ }),
      main.getByRole("row", { name: /^mobius-local-state Mobius implementer 2 2 2$/ }),
      main.getByRole("row", { name: /^write-issue Mobius lead_chat 0 2 0$/ }),
      main.getByRole("row", { name: /^write-issue Mobius implementer 0 2 0$/ }),
    ],
  );
  await screenshot(
    page,
    "usage-group-by",
    "/usage?group=%5B%22harness%22%2C%22role%22%5D",
    () => [],
    async (device) => {
      await main.getByRole("button", { name: "Group by: Harness · Role" }).click();
      if (device === "phone") {
        await expect(page.getByRole("checkbox", { name: "Harness", checked: true })).toBeVisible();
        await expect(page.getByRole("checkbox", { name: "Role", checked: true })).toBeVisible();
      } else {
        await expect(
          page.getByRole("menuitemcheckbox", { name: "Harness", checked: true }),
        ).toBeVisible();
        await expect(
          page.getByRole("menuitemcheckbox", { name: "Role", checked: true }),
        ).toBeVisible();
      }
    },
  );
  // The ended tasks end on Oct 10, Oct 11, Oct 12, Oct 13 and Oct 15 with the models sonnet and swe-1.5. Their first
  // state and their turns are before these days, so the other screens show only their working states.
  const qualityFrame = (device: string) => [
    ...frame(device, release),
    main.getByRole("tab", { name: "Quality", selected: true }),
  ];
  // The table is below the first screen, so the step scrolls the last row into the viewport. The row header is narrow,
  // so the scroll stays vertical. A full row would scroll the overflow box to the right on a phone.
  const showRow = (name: RegExp) => async () => {
    await main.getByRole("row", { name }).getByRole("rowheader").scrollIntoViewIfNeeded();
    await expect(main.getByRole("table").locator("..")).toHaveJSProperty("scrollLeft", 0);
  };
  await screenshot(
    page,
    "usage-quality",
    "/usage?tab=quality",
    (device) => [
      ...qualityFrame(device),
      main.getByRole("row", { name: /^All 5 60%/ }),
      ...usageDays.map((day) => main.getByText(day, { exact: true })),
    ],
    showRow(/^All 5 60%/),
  );
  await screenshot(
    page,
    "usage-quality-model",
    "/usage?tab=quality&group=%5B%22model%22%5D",
    (device) => [
      ...qualityFrame(device),
      main.getByRole("columnheader", { name: "Model" }),
      main.getByRole("row", { name: /^sonnet 3 100% 1\.3 2\.0/ }),
      main.getByRole("row", { name: /^swe-1\.5 2 0% 1\.5 0\.5/ }),
      main.locator('[data-slot="chart-legend"]').getByText("sonnet", { exact: true }),
      main.locator('[data-slot="chart-legend"]').getByText("swe-1.5", { exact: true }),
      ...usageDays.map((day) => main.getByText(day, { exact: true })),
    ],
    showRow(/^swe-1\.5 2 0% 1\.5 0\.5/),
  );
  await page.setViewportSize(viewports.phone);
  await page.goto("/usage?group=%5B%22model%22%5D");
  await expect(main.getByRole("row", { name: /swe-1\.5/ })).toBeVisible();
  expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(
    true,
  );
  await page.goto("/usage?tab=skills&group=%5B%22role%22%5D");
  await expect(main.getByRole("row", { name: /^write-issue Mobius lead_chat/ })).toBeVisible();
  expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(
    true,
  );

  // The fake Coordinator makes the actions with tool calls. The engine writes their rows at the real time.
  const waits = (count: number) => page.getByRole("heading", { name: `Waits for you (${count})` });
  const row = (title: string) => main.getByRole("listitem").filter({ hasText: title });
  const panel = page.getByRole("dialog");
  const note = panel.getByRole("textbox", { name: "Note for the Coordinator" });
  const fixActionTimes = async () => {
    await seen(page);
    expect((await page.request.post("/e2e/approvals/times/fix")).ok()).toBe(true);
  };
  const approvalReady = (device: string, count: string) => frame(device, release, {}, count);
  const answer = (title: string, text: string) => async () => {
    await row(title).getByRole("button", { name: "Answer" }).click();
    await note.fill(text);
  };
  const closePanel = async () => {
    await note.fill("");
    await page.keyboard.press("Escape");
  };
  // The chat scrolls to its end when it opens and when a message comes, so the end is the only stable place. The
  // fake Coordinator ends each of its calls with the message that gives the ID of the action. The decision of the Owner
  // follows it.
  const showEnd = (text: string) => async () => {
    await expect(cardOf(page, text)).toBeVisible();
    await expect
      .poll(() =>
        cardOf(page, text).evaluate((el) => {
          const list = el.parentElement;
          if (
            !list ||
            !(
              /Its ID is \d+, only for withdraw\.( The earlier action .* so this action does not replace it\.)?$/s.test(
                list.lastElementChild?.textContent ?? "",
              ) ||
              /^You (approved|rejected) .* · \d{2}:\d{2} [AP]M$/s.test(
                list.lastElementChild?.textContent ?? "",
              )
            )
          ) {
            return false;
          }
          list.scrollTop = list.scrollHeight;
          return list.scrollHeight - list.scrollTop - list.clientHeight < 1;
        }),
      )
      .toBe(true);
  };
  const decisionRecord = (decision: string, title: string) =>
    main.locator("[data-message]").filter({ hasText: `You ${decision} "${title}".` });
  const showDecision = (decision: string, title: string) => async () => {
    await expect(decisionRecord(decision, title)).toBeVisible();
    await showChatEnd(page);
    await expect(decisionRecord(decision, title)).toBeInViewport();
  };
  const showCardInView = async (title: string) => {
    await showEnd(title)();
    await cardOf(page, title).evaluate((el) => el.scrollIntoView({ block: "center" }));
    await expect(cardOf(page, title)).toBeInViewport({ ratio: 1 });
  };

  await page.setViewportSize(viewports.desktop);
  await page.goto("/chat");
  await ask(page, dropColumn);
  await expect(waits(1)).toBeVisible({ timeout: 30_000 });
  await ask(page, draftWorkstream);
  await expect(waits(2)).toBeVisible({ timeout: 30_000 });
  await fixActionTimes();
  await screenshot(
    page,
    "action-tray",
    "/chat",
    (device) => [
      ...approvalReady(device, "3"),
      waits(2),
      cardOf(page, createTitle).getByText("Waits for the approval"),
      cardOf(page, createTitle).getByRole("button", { name: "Answer" }),
      cardOf(page, leadTitle).getByRole("button", { name: "Answer" }),
      row(leadTitle).getByRole("button", { name: "Answer" }),
    ],
    showEnd(createTitle),
  );
  await screenshot(
    page,
    "action-approve",
    "/chat",
    (device) => [
      ...approvalReady(device, "3"),
      panel.getByText("A Playwright test buys a gift card"),
      note,
      panel.getByRole("button", { name: "Approve" }),
    ],
    async () => {
      await showEnd(createTitle)();
      await answer(createTitle, "Go ahead. Start with the table.")();
    },
    closePanel,
  );
  await screenshot(
    page,
    "action-labels",
    "/chat",
    (device) => [
      ...approvalReady(device, "3"),
      panel.getByText("mobius:maintenance"),
      panel.getByText("mobius:evergreen"),
      panel.getByText("Gift cards", { exact: true }),
    ],
    async () => {
      await showEnd(createTitle)();
      await answer(createTitle, "Go ahead. Start with the table.")();
      await expect
        .poll(() =>
          panel.locator("div.overflow-y-auto").evaluate((el) => {
            const chip = [...el.querySelectorAll("span")].find(
              (span) => span.textContent === "mobius:maintenance",
            );
            chip?.scrollIntoView({ block: "center" });
            if (!chip) return false;
            const box = el.getBoundingClientRect();
            const found = chip.getBoundingClientRect();
            return found.top >= box.top && found.bottom <= box.bottom;
          }),
        )
        .toBe(true);
    },
    closePanel,
  );
  await screenshot(
    page,
    "action-reject",
    "/chat",
    (device) => [
      ...approvalReady(device, "3"),
      panel.getByText("Wait until that migration is in the main branch."),
      note,
      panel.getByRole("button", { name: "Reject" }),
    ],
    async () => {
      await showEnd(createTitle)();
      await answer(leadTitle, "Wait for the migration of #12.")();
    },
    closePanel,
  );
  await screenshot(page, "action-inbox", "/inbox", (device) => [
    ...frame(device, release, { organizations: true }, "3"),
    row(createTitle),
    row(leadTitle),
  ]);

  // The Workstream #9999 closes before the approval.
  await openUnknownWorkstream(page);
  await page.goto("/chat");
  await ask(page, stopUnknown);
  await expect(waits(3)).toBeVisible({ timeout: 30_000 });
  await closeUnknownWorkstream(page);
  await fixActionTimes();
  await screenshot(
    page,
    "action-failed",
    "/chat",
    (device) => [
      ...approvalReady(device, "4"),
      panel.getByRole("alert").getByText(/#9999 is not an open Workstream/),
      cardOf(page, unknownTitle).getByText("Failed", { exact: true }),
      cardOf(page, unknownTitle).getByText(/#9999 is not an open Workstream/),
      // A tray read that comes before the failure closes the panel, and the panel opens again with the focus on the
      // dialog. A read after the failure keeps the panel, and the note keeps the focus.
      () => expect.poll(() => note.evaluate((field) => field.matches(":focus"))).toBe(false),
    ],
    async () => {
      await answer(unknownTitle, "Go ahead.")();
      await panel.getByRole("button", { name: "Approve" }).click();
      await expect(panel.getByRole("alert")).toBeVisible();
      await note.blur();
      await page.mouse.move(0, 0);
      await idle(page);
      await showEnd(unknownTitle)();
    },
    closePanel,
  );
  await screenshot(
    page,
    "action-failed-card",
    "/chat",
    (device) => [
      ...approvalReady(device, "4"),
      cardOf(page, unknownTitle).getByText("Failed", { exact: true }),
      cardOf(page, unknownTitle).getByText(/#9999 is not an open Workstream/),
      cardOf(page, unknownTitle).getByRole("button", { name: "Answer" }),
    ],
    async () => {
      await expect(panel).toBeHidden();
      await showEnd(unknownTitle)();
      await expect
        .poll(() =>
          cardOf(page, unknownTitle).evaluate((el) => {
            el.scrollIntoView({ block: "center" });
            const box = el.parentElement?.getBoundingClientRect();
            const found = el.getBoundingClientRect();
            return !!box && found.top >= box.top && found.bottom <= box.bottom;
          }),
        )
        .toBe(true);
    },
  );
  await screenshot(
    page,
    "action-rejected",
    "/chat",
    (device) => [
      ...approvalReady(device, "3"),
      waits(2),
      cardOf(page, unknownTitle).getByText("Rejected", { exact: true }),
      cardOf(page, unknownTitle).getByRole("button", { name: "Details" }),
      decisionRecord("rejected", unknownTitle),
    ],
    async (device) => {
      if (device === "desktop") {
        await answer(unknownTitle, "Wait for the migration of #12.")();
        await panel.getByRole("button", { name: "Reject" }).click();
        await expect(panel).toBeHidden();
        await skipNotice(page, noticeOf(page, `You rejected "${unknownTitle}".`));
        await fixRecordTimes(page);
        await page.goto("/chat");
      }
      const card = cardOf(page, unknownTitle);
      await expect(card.getByText("Rejected", { exact: true })).toBeVisible();
      await expect(waits(2)).toBeVisible();
      await expect(decisionRecord("rejected", unknownTitle)).toHaveCount(1);
      if (device === "desktop") {
        await showEnd(unknownTitle)();
        await expect(card).toBeInViewport({ ratio: 1 });
        await expect(decisionRecord("rejected", unknownTitle)).toBeInViewport({ ratio: 1 });
      } else {
        await showCardInView(unknownTitle);
      }
    },
  );
  // The Lead action has no decision, so the chat shows no Record for it. The state stays only for the
  // screenshot.
  const leadAction = await cardOf(page, leadTitle).getAttribute("data-action");
  const setLeadAction = async (state: string) => {
    const query = new URLSearchParams({ state, message: "" });
    expect((await page.request.put(`/e2e/actions/${leadAction}/state?${query}`)).ok()).toBe(true);
  };
  await setLeadAction("withdrawn");
  await screenshot(
    page,
    "action-withdrawn",
    "/chat",
    (device) => [
      ...approvalReady(device, "3"),
      waits(1),
      cardOf(page, leadTitle).getByText("Withdrawn by the agent", { exact: true }),
      cardOf(page, leadTitle).getByRole("button", { name: "Details" }),
    ],
    async () => {
      await showCardInView(leadTitle);
      await expect(
        main.locator("[data-message]").filter({ hasText: `You approved "${leadTitle}".` }),
      ).toHaveCount(0);
    },
  );
  await setLeadAction("pending");

  // The fake Coordinator asks a question with options. The answer ends the question.
  await page.goto("/chat");
  await ask(page, askStore);
  await expect(waits(3)).toBeVisible({ timeout: 30_000 });
  await fixActionTimes();
  const group = (name: string) => panel.getByRole("group", { name });
  const option = (name: string, title: string) => group(name).getByRole("button", { name: title });
  await screenshot(
    page,
    "answer-options",
    "/chat",
    (device) => [
      ...approvalReady(device, "4"),
      group(storeQuestion).getByRole("button", { name: "SQLite", pressed: true }),
      group(checksQuestion).getByRole("button", { name: "Tests", pressed: true }),
      option(checksQuestion, "Types"),
      chatEnd,
    ],
    async () => {
      await row(storeQuestion).getByRole("button", { name: "Answer" }).click();
      await option(storeQuestion, "SQLite").click();
      await option(checksQuestion, "Tests").click();
      await option(checksQuestion, "Types").scrollIntoViewIfNeeded();
    },
    () => page.keyboard.press("Escape"),
  );
  const other = (name: string) => group(name).getByRole("textbox", { name: "Other" });
  const selectOther = (name: string, text: string) => async () => {
    await row(storeQuestion).getByRole("button", { name: "Answer" }).click();
    await option(name, "Other").click();
    await other(name).fill(text);
    await other(name).scrollIntoViewIfNeeded();
  };
  await screenshot(
    page,
    "answer-other-single",
    "/chat",
    (device) => [
      ...approvalReady(device, "4"),
      group(storeQuestion).getByRole("button", { name: "Other", pressed: true }),
      other(storeQuestion),
      chatEnd,
    ],
    selectOther(storeQuestion, "Files in a folder"),
    () => page.keyboard.press("Escape"),
  );
  await screenshot(
    page,
    "answer-other-multiple",
    "/chat",
    (device) => [
      ...approvalReady(device, "4"),
      group(checksQuestion).getByRole("button", { name: "Other", pressed: true }),
      other(checksQuestion),
      chatEnd,
    ],
    selectOther(checksQuestion, "Spelling"),
    () => page.keyboard.press("Escape"),
  );
  const noted = page.getByText("The answer is noted.", { exact: true });
  const notedBefore = await noted.count();
  await row(storeQuestion).getByRole("button", { name: "Answer" }).click();
  await panel.getByRole("textbox", { name: "Your answer" }).fill("Keep the old data.");
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(panel).toBeHidden();
  await expect(noted).toHaveCount(notedBefore + 1);

  // The cards of the questions. The end of the chat is the only stable scroll, and the Coordinator ends each turn with
  // its message.
  const questionCard = (text: string) =>
    page.locator("[data-question]").filter({ hasText: text }).last();
  const showQuestionEnd = (text: string) => async () => {
    await expect(questionCard(text)).toBeVisible();
    await idle(page);
    await expect
      .poll(() =>
        questionCard(text).evaluate((el) => {
          const list = el.parentElement;
          if (!list) {
            return false;
          }
          list.scrollTop = list.scrollHeight;
          return list.scrollHeight - list.scrollTop - list.clientHeight < 1;
        }),
      )
      .toBe(true);
  };
  await row(leadTitle).getByRole("button", { name: "Answer" }).click();
  await decide(page, panel, "reject");
  await expect(panel).toBeHidden();
  await settle(page);
  expect((await page.request.post("/e2e/approvals/times/fix")).ok()).toBe(true);

  const storeCard = "The shop needs a store for the plans.";
  await expect(questionCard(storeCard).getByText("Answered", { exact: true })).toBeVisible();
  await fixActionTimes();
  await screenshot(
    page,
    "question-answered",
    "/chat",
    (device) => [
      ...approvalReady(device, "1"),
      questionCard(storeCard).getByText("Answered", { exact: true }),
      questionCard(storeCard).getByText("Keep the old data."),
      questionCard(storeCard).getByRole("button", { name: "Details" }),
    ],
    showQuestionEnd(storeCard),
  );
  await screenshot(
    page,
    "question-details",
    "/chat",
    (device) => [
      ...approvalReady(device, "1"),
      panel.getByText(storeCard),
      group(storeQuestion),
      panel.getByText("Your answer", { exact: true }),
      panel.getByText("Keep the old data."),
    ],
    async () => {
      await showQuestionEnd(storeCard)();
      await questionCard(storeCard).getByRole("button", { name: "Details" }).click();
    },
    () => page.keyboard.press("Escape"),
  );

  // The fake Coordinator asks whether to draft the Workstream, and withdraws the question after the screenshot.
  await page.goto("/chat");
  await ask(page, askDraft);
  await expect(waits(1)).toBeVisible({ timeout: 30_000 });
  await fixActionTimes();
  await screenshot(
    page,
    "question-open",
    "/chat",
    (device) => [
      ...approvalReady(device, "2"),
      waits(1),
      questionCard(draftQuestion).getByText("Waits for your answer", { exact: true }),
      questionCard(draftQuestion).getByRole("button", { name: "Answer" }),
    ],
    showQuestionEnd(draftQuestion),
  );
  await ask(page, withdrawDraft);
  await expect(waits(1)).toBeHidden({ timeout: 30_000 });
  await fixActionTimes();
  await screenshot(
    page,
    "question-withdrawn",
    "/chat",
    (device) => [
      ...approvalReady(device, "1"),
      questionCard(draftQuestion).getByText("Withdrawn", { exact: true }),
    ],
    showQuestionEnd(draftQuestion),
  );

  // The title of the question has one long word. The sheet must wrap it and stay inside the screen.
  await page.unroute(inboxRoute);
  await page.route(inboxRoute, (route) =>
    route.fulfill({ json: { data: [longWordQuestionItem] } }),
  );
  await screenshot(
    page,
    "question-long-title",
    "/chat",
    () => [
      panel.getByText(longWordTitle),
      panel.getByText("The shop needs a store for the plans."),
      group("Which store?"),
      option("Which store?", "SQLite"),
      option("Which store?", "Postgres"),
    ],
    async () => {
      await expect(row(longWordTitle)).toBeVisible();
      await chatEnd(page);
      await row(longWordTitle).getByRole("button", { name: "Answer" }).click();
      await expect(panel).toBeVisible();
    },
    () => page.keyboard.press("Escape"),
  );
  await page.unroute(inboxRoute);

  // The fake Lead of #14 proposes a new Brief. The approval changes the Brief, and the last call sets it back.
  await page.goto("/workstreams/owner/shop/14");
  await sendToLead(page, editBrief);
  await expect(waits(1)).toBeVisible({ timeout: 30_000 });
  await fixActionTimes();
  const openBrief = async () => {
    await showEnd(briefTitle)();
    await row(briefTitle).getByRole("button", { name: "Answer" }).click();
    await expect(addedText(panel)).toHaveCount(2);
  };
  await screenshot(
    page,
    "action-brief-hidden",
    "/workstreams/owner/shop/14",
    (device) => [
      ...approvalReady(device, "2"),
      addedText(panel).first(),
      addedText(panel).last(),
      removedSwitch(panel),
    ],
    async () => {
      await openBrief();
      await expect(removedSwitch(panel)).not.toBeChecked();
      await expect(removedText(panel)).toHaveCount(0);
    },
    () => page.keyboard.press("Escape"),
  );
  await screenshot(
    page,
    "action-brief-diff",
    "/workstreams/owner/shop/14",
    (device) => [
      ...approvalReady(device, "2"),
      removedText(panel).first(),
      removedText(panel).last(),
      addedText(panel).first(),
      addedText(panel).last(),
      removedSwitch(panel),
    ],
    async () => {
      await openBrief();
      await removedSwitch(panel).click();
      await expect(removedSwitch(panel)).toBeChecked();
      await expect(removedText(panel)).toHaveCount(2);
    },
    () => page.keyboard.press("Escape"),
  );
  const briefKey = await answerDraftKeyOf(
    page,
    (item) => item.action?.tool === "edit_workstream" && item.action.state === "pending",
  );
  await screenshot(
    page,
    "action-brief-attachments",
    "/workstreams/owner/shop/14",
    (device) => [
      ...approvalReady(device, "2"),
      addedText(panel).first(),
      panel.locator("[data-attachment-card='inbox-item']"),
      panel.locator("[data-attachment-card='selection']"),
      panel.getByRole("img", { name: "Image 1" }),
      panel.getByRole("button", { name: "Approve" }),
    ],
    async () => {
      await attachToPanel(page, briefKey, openBrief);
    },
    // The page keeps the draft in memory, so it loads again. Else the approval below sends the attachments.
    async () => {
      await page.keyboard.press("Escape");
      await page.evaluate(clearDrafts);
      await page.reload();
    },
  );
  const quoteInBrief = async () => {
    await openBrief();
    await addedText(panel).first().scrollIntoViewIfNeeded();
    await selectText(addedText(panel).first(), "two months");
  };
  const briefQuotePopover = page.getByRole("button", { name: "Add to the note" });
  await screenshot(
    page,
    "action-brief-quote-popover",
    "/workstreams/owner/shop/14",
    () => [addedText(panel).first(), briefQuotePopover],
    quoteInBrief,
    () => page.keyboard.press("Escape"),
  );
  await screenshot(
    page,
    "action-brief-quote",
    "/workstreams/owner/shop/14",
    () => [
      addedText(panel).first(),
      panel.locator("[data-attachment-card='selection']").filter({ hasText: "two months" }),
    ],
    async () => {
      await quoteInBrief();
      await expect(briefQuotePopover).toBeVisible();
      await briefQuotePopover.click();
    },
    // The page keeps the draft in memory, so it loads again. Else the approval below sends the quote.
    async () => {
      await page.keyboard.press("Escape");
      await page.evaluate(clearDrafts);
      await page.reload();
    },
  );
  await row(briefTitle).getByRole("button", { name: "Answer" }).click();
  await decide(page, panel, "approve");
  await expect(panel).toBeHidden();
  await expect(waits(1)).toBeHidden();
  const briefCard = () => cardOf(page, briefTitle);
  const unreadBrief = () =>
    page.evaluate(`fetch("/api/unread")
      .then((response) => response.json())
      .then(({ data }) => data.some((chat) => chat.repository === "owner/shop" && chat.workstream === 14 && chat.count > 0))`);
  const showDoneCard = (title: string) => async () => {
    const card = cardOf(page, title);
    await expect(card.getByText("Done", { exact: true })).toBeVisible();
    await expect(card.getByRole("button", { name: "Details" })).toBeVisible();
    await expect.poll(unreadBrief).toBe(false);
    await expect
      .poll(() =>
        card.evaluate((el) => {
          const list = el.parentElement;
          if (!list) {
            return false;
          }
          list.scrollTop = list.scrollHeight;
          return list.scrollHeight - list.scrollTop - list.clientHeight < 1;
        }),
      )
      .toBe(true);
  };
  const showBriefCard = showDoneCard(briefTitle);
  await page.goto("/workstreams/owner/shop/14");
  await expect(briefCard().getByText("Done", { exact: true })).toBeVisible();
  await fixActionTimes();
  await screenshot(
    page,
    "action-brief-done",
    "/workstreams/owner/shop/14",
    (device) => [
      ...approvalReady(device, "1"),
      briefCard().getByText("Done", { exact: true }),
      briefCard().getByRole("button", { name: "Details" }),
    ],
    showBriefCard,
  );
  await screenshot(
    page,
    "action-approved-record",
    "/workstreams/owner/shop/14",
    (device) => [...approvalReady(device, "1"), decisionRecord("approved", briefTitle)],
    showDecision("approved", briefTitle),
  );
  const openBriefDetails = async () => {
    await showBriefCard();
    await briefCard().getByRole("button", { name: "Details" }).click();
    await expect(addedText(panel)).toHaveCount(2);
  };
  await screenshot(
    page,
    "action-brief-details",
    "/workstreams/owner/shop/14",
    (device) => [
      ...approvalReady(device, "1"),
      addedText(panel).first(),
      addedText(panel).last(),
      removedSwitch(panel),
    ],
    async () => {
      await openBriefDetails();
      await expect(removedSwitch(panel)).not.toBeChecked();
      await expect(removedText(panel)).toHaveCount(0);
    },
    () => page.keyboard.press("Escape"),
  );
  await screenshot(
    page,
    "action-brief-details-all",
    "/workstreams/owner/shop/14",
    (device) => [
      ...approvalReady(device, "1"),
      removedText(panel).first(),
      removedText(panel).last(),
      addedText(panel).first(),
      addedText(panel).last(),
      removedSwitch(panel),
    ],
    async () => {
      await openBriefDetails();
      await removedSwitch(panel).click();
      await expect(removedSwitch(panel)).toBeChecked();
      await expect(removedText(panel)).toHaveCount(2);
    },
    () => page.keyboard.press("Escape"),
  );
  await restoreBrief(page);
  await settle(page);

  // The fake Lead of #14 sends a message to the Lead of #12. The Owner rejects it after the screenshot.
  await page.goto("/workstreams/owner/shop/14");
  await sendToLead(page, messageLeadOfTwelve);
  await expect(waits(1)).toBeVisible({ timeout: 30_000 });
  await fixActionTimes();
  await screenshot(
    page,
    "action-lead-sender",
    "/workstreams/owner/shop/14",
    (device) => [
      ...approvalReady(device, "2"),
      panel.getByRole("link", { name: "#14 Early renewals" }),
      panel.getByText(waitText),
      panel.getByRole("textbox", { name: "Note for the Lead" }),
      panel.getByRole("button", { name: "Reject" }),
    ],
    async () => {
      await showEnd(leadToLeadTitle)();
      await row(leadToLeadTitle).getByRole("button", { name: "Answer" }).click();
    },
    () => page.keyboard.press("Escape"),
  );
  await row(leadToLeadTitle).getByRole("button", { name: "Answer" }).click();
  await decide(page, panel, "reject");
  await expect(panel).toBeHidden();
  await expect(waits(1)).toBeHidden();
  await settle(page);
  await fixActionTimes();
  await screenshot(
    page,
    "action-rejected-record",
    "/workstreams/owner/shop/14",
    (device) => [...approvalReady(device, "1"), decisionRecord("rejected", leadToLeadTitle)],
    showDecision("rejected", leadToLeadTitle),
  );

  // The fake Lead of #14 proposes a new title. The Owner rejects it after the screenshot, so the title stays.
  await page.goto("/workstreams/owner/shop/14");
  await sendToLead(page, renameWorkstream);
  await expect(waits(1)).toBeVisible({ timeout: 30_000 });
  await fixActionTimes();
  await screenshot(
    page,
    "action-title",
    "/workstreams/owner/shop/14",
    (device) => [
      ...approvalReady(device, "2"),
      removedText(panel),
      addedText(panel),
      removedSwitch(panel),
      panel.getByRole("button", { name: "Reject" }),
    ],
    async () => {
      await showEnd(titleActionTitle)();
      await row(titleActionTitle).getByRole("button", { name: "Answer" }).click();
      await expect(addedText(panel)).toHaveText("Faster");
      await removedSwitch(panel).click();
      await expect(removedText(panel)).toHaveText("Early");
    },
    () => page.keyboard.press("Escape"),
  );
  await row(titleActionTitle).getByRole("button", { name: "Answer" }).click();
  await decide(page, panel, "reject");
  await expect(panel).toBeHidden();
  await expect(waits(1)).toBeHidden();
  await settle(page);
  await fixActionTimes();

  // The fake Lead of #14 changes and then deletes its recurring task. The fake Lead knows the ID 3 of the task: the
  // fixtures have the IDs 1 and 2. The delete removes the task, so no other step sees it.
  const recurringText =
    "Check these every morning:\n\n- the open pull requests\n- the failed checks\n- the pages of <chain name>\n\nTell me which ones wait for a review.";
  const recurringAdded = await page.request.post(
    `/e2e/recurring-tasks/owner/shop/14?cron=${encodeURIComponent("0 8 * * 1-5")}&text=${encodeURIComponent(recurringText)}`,
  );
  expect(await recurringAdded.text()).toBe("3");
  await page.goto("/workstreams/owner/shop/14");
  await sendToLead(page, changeRecurring);
  await expect(waits(1)).toBeVisible({ timeout: 30_000 });
  await fixActionTimes();
  await screenshot(
    page,
    "action-recurring-update",
    "/workstreams/owner/shop/14",
    (device) => [
      ...approvalReady(device, "2"),
      removedText(panel).first(),
      addedText(panel).first(),
      removedSwitch(panel),
    ],
    async () => {
      await showEnd(changeRecurringTitle)();
      await row(changeRecurringTitle).getByRole("button", { name: "Answer" }).click();
      await expect(addedText(panel).first()).toBeVisible();
      await expect(addedText(panel).getByText("and the old branches")).toBeVisible();
      await expect(
        panel.getByRole("listitem").getByText("the pages of <chain name>"),
      ).toBeVisible();
      await removedSwitch(panel).click();
      await expect(removedSwitch(panel)).toBeChecked();
      await expect(removedText(panel).first()).toBeVisible();
    },
    () => page.keyboard.press("Escape"),
  );
  await row(changeRecurringTitle).getByRole("button", { name: "Answer" }).click();
  await decide(page, panel, "approve");
  await expect(panel).toBeHidden();
  await expect(waits(1)).toBeHidden();
  await page.goto("/workstreams/owner/shop/14");
  await expect(cardOf(page, changeRecurringTitle).getByText("Done", { exact: true })).toBeVisible();
  await fixActionTimes();
  await screenshot(
    page,
    "action-recurring-update-done",
    "/workstreams/owner/shop/14",
    (device) => [
      ...approvalReady(device, "1"),
      removedSwitch(panel),
      addedText(panel).first(),
      panel.getByText("Done", { exact: true }),
    ],
    async () => {
      await showDoneCard(changeRecurringTitle)();
      await cardOf(page, changeRecurringTitle).getByRole("button", { name: "Details" }).click();
      await expect(addedText(panel).first()).toBeVisible();
      await expect(removedText(panel)).toHaveCount(0);
    },
    () => page.keyboard.press("Escape"),
  );
  await sendToLead(page, deleteRecurring);
  await expect(waits(1)).toBeVisible({ timeout: 30_000 });
  await fixActionTimes();
  await screenshot(
    page,
    "action-recurring-delete",
    "/workstreams/owner/shop/14",
    (device) => [
      ...approvalReady(device, "2"),
      panel.getByText("the failed checks and the old branches"),
      panel.getByText("0 10 * * 1-5"),
    ],
    async () => {
      await showEnd(deleteRecurringTitle)();
      await row(deleteRecurringTitle).getByRole("button", { name: "Answer" }).click();
      await expect(panel.getByText("0 10 * * 1-5")).toBeVisible();
    },
    () => page.keyboard.press("Escape"),
  );
  await row(deleteRecurringTitle).getByRole("button", { name: "Answer" }).click();
  await decide(page, panel, "approve");
  await expect(panel).toBeHidden();
  await expect(waits(1)).toBeHidden();
  await settle(page);

  // The note closes a Workstream whose tasks are all closed.
  await page.setViewportSize(viewports.desktop);
  await page.goto("/workstreams/owner/shop/13");
  await main.getByRole("button", { name: "Close Workstream" }).click();
  await expect(page).toHaveURL("/workstreams");
  await expect(main.getByRole("heading", { name: "Evergreen" })).toBeVisible();
  await expect(main.getByText("Seasonal prices")).toBeHidden();

  await page.goto("/api/github/user-callback?code=shop-code");
  const inboxQuestionQuery = new URLSearchParams({
    kind: "question",
    repository: "owner/shop",
    workstream: "12",
    issue: "7",
    title: "Add plan prices",
    reason: "The Lead asks a question",
    text: "Should prices show without tax?",
  });
  const createdQuestion = await page.request.post(`/e2e/inbox-items?${inboxQuestionQuery}`);
  expect(createdQuestion.ok()).toBe(true);
  const inboxQuestionId = Number(await createdQuestion.text());
  await page.goto("/workstreams/owner/shop/12");
  const inboxQuestionRow = main
    .getByRole("list", { name: "Pending actions" })
    .getByRole("listitem")
    .filter({ hasText: "Add plan prices" });
  await expect(inboxQuestionRow).toBeVisible();
  await inboxQuestionRow.getByRole("button", { name: "Answer" }).click();
  const inboxAnswerText = "Yes, show prices without tax.";
  await page
    .getByRole("dialog")
    .getByRole("textbox", { name: "Your answer" })
    .fill(inboxAnswerText);
  const inboxAnswered = page.waitForResponse(`**/api/inbox/${inboxQuestionId}/answer`);
  await page.getByRole("dialog").getByRole("button", { name: "Send", exact: true }).click();
  expect((await inboxAnswered).status()).toBe(200);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await skipNotice(page, noticeOf(page, 'You answered "Add plan prices" of #7.'));
  await page.request.delete(`/e2e/inbox-items/${inboxQuestionId}`);
  await fixRecordTimes(page);
  await page.evaluate(clearDrafts);
  const inboxAnswerMessage = main.locator("[data-message]", { hasText: inboxAnswerText });
  await screenshot(
    page,
    "chat-inbox-question-answer",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, release),
      inboxAnswerMessage.getByText("#7", { exact: true }),
      inboxAnswerMessage.getByText("Add plan prices"),
      inboxAnswerMessage.getByRole("img", { name: "Sent from the Inbox at 09:30 AM" }),
      chatEnd,
    ],
    async () => {
      await showChatEnd(page);
      await expect(inboxAnswerMessage).toBeInViewport();
    },
  );

  const inboxTodoQuery = new URLSearchParams({
    kind: "todo",
    repository: "owner/shop",
    workstream: "12",
    issue: "7",
    pullRequest: "44",
    title: "MOBIUS_SMTP_HOST",
    reason: "mandatory \u00b7 Deployment needs",
    text: "env_var: MOBIUS_SMTP_HOST",
  });
  const createdTodo = await page.request.post(`/e2e/inbox-items?${inboxTodoQuery}`);
  expect(createdTodo.ok()).toBe(true);
  const inboxTodoId = Number(await createdTodo.text());
  await page.goto("/workstreams/owner/shop/12");
  const inboxTodoRow = main
    .getByRole("list", { name: "Pending actions" })
    .getByRole("listitem")
    .filter({ hasText: "Deployment todos" });
  await expect(inboxTodoRow).toBeVisible();
  await inboxTodoRow.getByRole("button", { name: "Complete todos (1)" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "MOBIUS_SMTP_HOST" }).click();
  const inboxTodoNote = "Set MOBIUS_SMTP_HOST to smtp.example.com.";
  await page.getByRole("dialog").getByRole("textbox", { name: "Note" }).fill(inboxTodoNote);
  const inboxTodoDone = page.waitForResponse(`**/api/inbox/${inboxTodoId}/done`);
  await page.getByRole("dialog").getByRole("button", { name: "Send", exact: true }).click();
  expect((await inboxTodoDone).status()).toBe(200);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await skipNotice(page, noticeOf(page, 'You marked the todo "MOBIUS_SMTP_HOST"'));
  await page.request.delete(`/e2e/inbox-items/${inboxTodoId}`);
  // Completing a todo with a note sends the note to the Lead chat, so wait for the reply before fixing times.
  await idle(page, "/api/chat?organization=owner&repository=owner%2Fshop&workstream=12");
  await fixRecordTimes(page);
  await page.evaluate(clearDrafts);
  const inboxTodoMessage = main.locator("[data-message]", { hasText: inboxTodoNote });
  const inboxTodoRecord = main.locator("[data-message]", {
    hasText: 'You marked the todo "MOBIUS_SMTP_HOST" of PR #44 as done.',
  });
  await screenshot(
    page,
    "chat-inbox-todo-note",
    "/workstreams/owner/shop/12",
    (device) => [
      ...frame(device, release),
      inboxTodoMessage.getByText("PR #44", { exact: true }),
      inboxTodoMessage.getByText("MOBIUS_SMTP_HOST", { exact: true }),
      inboxTodoRecord,
      chatEnd,
    ],
    async () => {
      await showChatEnd(page);
      await expect(inboxTodoMessage).toBeInViewport();
      await expect(inboxTodoRecord).toBeInViewport();
    },
  );

  // Opening a chat of plants saves plants as the organization, so this screenshot comes last.
  const pictures = main.getByRole("img", { name: /^Picture \d of message/ });
  await screenshot(
    page,
    "chat-history-images",
    "/workstreams/plants/garden/25",
    (device) => [
      ...(device === "desktop"
        ? [
            release,
            page.getByLabel("Work in another organization"),
            page.locator('nav a[href="/workstreams/plants/garden/25"]'),
          ]
        : [page.getByLabel("Upgrade available")]),
      main.getByText("This is the new plan page."),
      pictures.last(),
    ],
    async () => {
      await expect(pictures).toHaveCount(3);
      for (let position = 0; position < 3; position++) {
        await expect(pictures.nth(position)).toHaveJSProperty("naturalWidth", 200);
      }
      await pictures.last().scrollIntoViewIfNeeded();
      await expect(pictures.last()).toBeInViewport();
    },
  );
  const withCard = main.locator("[data-message]", { hasText: "This is the new plan page." });
  await screenshot(
    page,
    "chat-history-inbox-item",
    "/workstreams/plants/garden/25",
    (device) => [
      ...(device === "desktop"
        ? [release, page.getByLabel("Work in another organization")]
        : [page.getByLabel("Upgrade available")]),
      withCard.locator("[data-attachment-card='inbox-item']"),
      withCard.getByRole("link", { name: /Integrate loyalty plans/ }),
      withCard.getByText("PR #44 is ready to merge"),
    ],
    async () => {
      await expect(pictures).toHaveCount(3);
      for (let position = 0; position < 3; position++) {
        await expect(pictures.nth(position)).toHaveJSProperty("naturalWidth", 200);
      }
      await withCard.evaluate((el) => el.scrollIntoView({ block: "start" }));
    },
  );
  const plantsFrame = (device: string, workstream: number) => [
    ...(device === "desktop"
      ? [
          release,
          page.getByLabel("Work in another organization"),
          page.locator(`nav a[href="/workstreams/plants/garden/${workstream}"]`),
        ]
      : [page.getByLabel("Upgrade available")]),
    page.getByText(/^antigravity paused until Sep 28, 12:00\sPM$/),
  ];
  // The chat tests of the later projects need the first unread message of these chats.
  await page.route("/api/chat/seen", (route) => route.fulfill({ status: 204 }));
  await screenshot(
    page,
    "chat-not-delivered",
    "/workstreams/plants/garden/14",
    (device) => [
      ...plantsFrame(device, 14),
      main.getByLabel("Not delivered, the agent failed, at 09:30"),
    ],
    async () => {
      await expect(main.getByText("It shows this crossed O icon. Should be a tick.")).toBeVisible();
      await showChatEnd(page);
    },
  );
  await screenshot(
    page,
    "chat-cancelled",
    "/workstreams/plants/garden/15",
    (device) => [
      ...plantsFrame(device, 15),
      main.getByLabel("Cancelled, sent again below, at 09:30"),
      main.getByText("Plan the tiers for the shop.").first(),
      chatEnd,
    ],
    async () => {
      await expect(main.getByText("Plan the tiers for the shop.")).toHaveCount(2);
      await showChatEnd(page);
    },
  );
  const voiceText = "Add a price for the yearly plan.";
  await page.route("**/api/chat?*", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { data: { messages: Record<string, unknown>[] } };
    const last = body.data.messages.at(-1);
    if (!new URL(route.request().url()).searchParams.has("before") && last) {
      body.data.messages.push({
        ...last,
        id: Number(last.id) + 1,
        author: "Owner",
        text: voiceText,
        images: 0,
        inboxItems: [],
        voice: true,
        voiceSeconds: 75,
        deliveredAt: last.time,
        failedAt: null,
        cancelledAt: null,
        stoppedAt: null,
        action: null,
        question: null,
      });
    }
    await route.fulfill({ response, json: body });
  });
  const voiceMessage = main.locator("[data-message]", { hasText: voiceText });
  await screenshot(
    page,
    "chat-history-voice",
    "/workstreams/plants/garden/25",
    (device) => [
      ...plantsFrame(device, 25),
      voiceMessage.getByRole("group", { name: "Voice recording" }).getByText("Voice 1:15"),
    ],
    async () => {
      await showChatEnd(page);
      await expect(voiceMessage.getByRole("group", { name: "Voice recording" })).toBeInViewport();
    },
  );
  await page.unroute("**/api/chat?*");
  await page.unroute("/api/chat/seen");

  // antigravity has Role users, so each screen shows its line. Only settings of plants/garden#20 use dsh, so its
  // line shows on each page of plants and not in owner.
  const pause = (harness: string) => page.locator(`[data-pause="${harness}"]`);
  const pauseToggle = (harness: string) =>
    pause(harness).getByRole("button", { name: new RegExp(`^${harness} paused until`) });
  const noDSH: Wait = () => expect(page.getByText(/dsh paused until/)).toHaveCount(0);
  const settingOfOwner = pause("antigravity").getByText(
    "Implementer setting of owner/shop#30 Name the plan tiers",
  );
  const settingOfOwnerTask = "/e2e/tasks/owner/shop/30/antigravity";
  expect((await page.request.put(settingOfOwnerTask)).ok()).toBe(true);
  await page.evaluate(() => localStorage.setItem("organization", "plants"));
  await screenshot(
    page,
    "pause-lines-closed",
    "/workstreams",
    () => [
      pauseToggle("antigravity"),
      pauseToggle("dsh"),
      () => expect(pauseToggle("antigravity")).toHaveAttribute("aria-expanded", "false"),
      () => expect(pauseToggle("dsh")).toHaveAttribute("aria-expanded", "false"),
      () => expect(pause("antigravity")).toBeInViewport(),
      () => expect(pause("dsh")).toBeInViewport(),
    ],
    async () => {
      await expect(pauseToggle("dsh")).toBeVisible();
      await pause("dsh").scrollIntoViewIfNeeded();
    },
  );
  await screenshot(
    page,
    "pause-lines-open",
    "/workstreams",
    () => [
      pause("antigravity").getByText("Researcher role"),
      pause("antigravity").getByText("Curator role"),
      pause("dsh").getByText("Implementer setting of plants/garden#20 Plant tulips"),
      pause("dsh").getByText("Implementer setting of plants/garden#22 Buy tulip bulbs"),
      () => expect(settingOfOwner).toHaveCount(0),
      () => expect(pause("antigravity")).toBeInViewport(),
      () => expect(pause("dsh")).toBeInViewport(),
    ],
    async () => {
      await pauseToggle("antigravity").click();
      await pauseToggle("dsh").click();
      await expect(
        pause("dsh").getByText("Implementer setting of plants/garden#22 Buy tulip bulbs"),
      ).toBeVisible();
      await pause("dsh").scrollIntoViewIfNeeded();
    },
  );
  await page.evaluate(() => localStorage.setItem("organization", "owner"));
  await screenshot(
    page,
    "pause-lines-open-owner",
    "/workstreams",
    () => [
      pause("antigravity").getByText("Researcher role"),
      settingOfOwner,
      noDSH,
      () => expect(pause("antigravity")).toBeInViewport(),
    ],
    async () => {
      await pauseToggle("antigravity").click();
      await expect(settingOfOwner).toBeVisible();
      await pause("antigravity").scrollIntoViewIfNeeded();
    },
  );
  expect((await page.request.delete(settingOfOwnerTask)).ok()).toBe(true);
  const subscriptionPause = "/e2e/pauses/claude-code/subscription";
  expect((await page.request.put(subscriptionPause)).ok()).toBe(true);
  await screenshot(
    page,
    "pause-subscription",
    "/workstreams",
    () => [
      pauseToggle("claude-code"),
      pause("claude-code").getByText("Claude Code cannot use the Claude subscription."),
      pause("claude-code").getByRole("link", { name: "https://claude.ai/settings/billing" }),
      noDSH,
      () => expect(pause("claude-code")).toBeInViewport(),
    ],
    async () => {
      await expect(pause("claude-code")).toBeVisible();
      await pause("claude-code").scrollIntoViewIfNeeded();
    },
  );
  expect((await page.request.delete(subscriptionPause)).ok()).toBe(true);
  await page.route("**/api/network", (route) =>
    route.fulfill({ json: { data: { lostAt: "2026-09-28T12:00:00Z" } } }),
  );
  const networkLost = page.locator('[data-network="lost"]');
  await screenshot(
    page,
    "network-lost",
    "/workstreams",
    () => [
      () =>
        expect(networkLost).toHaveText(
          /^No network since Sep 28, 12:00\sPM\. Mobius waits for the network\.$/,
        ),
      () => expect(networkLost).toBeInViewport(),
    ],
    async () => {
      await expect(networkLost).toBeVisible();
      await networkLost.scrollIntoViewIfNeeded();
    },
  );
  await page.unroute("**/api/network");
  await screenshot(
    page,
    "pause-users-global-roles",
    "/settings/roles",
    () => [
      pauseToggle("antigravity"),
      main.getByRole("button", { name: /^Lead/ }),
      noDSH,
      () => expect(pause("antigravity")).toBeInViewport(),
    ],
    async () => {
      await expect(pauseToggle("antigravity")).toBeVisible();
      await pause("antigravity").scrollIntoViewIfNeeded();
    },
  );
  await screenshot(
    page,
    "pause-users-workstream",
    "/workstreams/plants/garden/20",
    () => [
      pauseToggle("antigravity"),
      pauseToggle("dsh"),
      pause("dsh").getByText("Implementer setting of plants/garden#20 Plant tulips"),
      pause("dsh").getByText("Implementer setting of plants/garden#21 Dig the tulip beds"),
      pause("dsh").getByText("Implementer setting of plants/garden#22 Buy tulip bulbs"),
      () => expect(pause("dsh")).toBeInViewport(),
    ],
    async () => {
      await pauseToggle("dsh").click();
      await expect(
        pause("dsh").getByText("Implementer setting of plants/garden#22 Buy tulip bulbs"),
      ).toBeVisible();
      await pause("dsh").scrollIntoViewIfNeeded();
    },
  );
});
