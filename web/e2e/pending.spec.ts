import { expect, test, type Locator, type Page } from "@playwright/test";
import { addStoppedItems, removeItems } from "./stopped-items.js";

test.beforeEach(async ({ page }) => {
  await page.goto("/github");
  await page.getByLabel("Access password").fill("correct horse");
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page.getByLabel("Access password")).toBeHidden();
});

// Holds each request that matches until release. Then it answers with an error, so the request never reaches the
// server and the data stays.
async function hold(page: Page, url: string, method: string) {
  let requests = 0;
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route(url, async (route) => {
    if (route.request().method() !== method) {
      await route.fallback();
      return;
    }
    requests++;
    await released;
    await route.fulfill({ status: 500, json: { error: "The server failed." } });
  });
  return { requests: () => requests, release };
}

const spinner = (button: Locator) => button.locator('[data-slot="spinner"]');

const roleUser = {
  kind: "role",
  role: "implementer",
  binding: "",
  repository: "",
  number: 0,
  title: "",
  workstreamRepository: "",
  workstream: 0,
  workstreamTitle: "",
};

// The button is disabled and shows the spinner while the request runs. A second tap sends no second request. After
// the error, the button is active again.
async function checkPending(button: Locator, held: Awaited<ReturnType<typeof hold>>) {
  await button.click();
  await expect(button).toBeDisabled();
  await expect(spinner(button)).toBeVisible();
  await button.click({ force: true });
  expect(held.requests()).toBe(1);
  held.release();
  await expect(button).toBeEnabled();
  await expect(spinner(button)).toHaveCount(0);
}

test("Resume in the Lead chat sends one request, and a failed request shows the error in the dialog", async ({
  page,
}) => {
  await page.goto("/api/github/user-callback?code=user-code");
  const ids = await addStoppedItems(page, 20, [
    [21, "Dig the tulip beds"],
    [22, "Buy tulip bulbs"],
  ]);
  await page.goto("/workstreams/plants/garden/20");
  const main = page.getByRole("main");
  const held = await hold(page, "**/api/repositories/*/*/issues/*/resume", "POST");
  const resume = main.getByRole("button", { name: "Resume", exact: true });
  await expect(resume).toHaveCount(2);

  await resume.first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Resume", exact: true }).click();
  await expect.poll(() => held.requests()).toBe(1);
  held.release();
  await expect(dialog.getByRole("alert")).toHaveText("The server failed.");
  expect(held.requests()).toBe(1);
  await page.keyboard.press("Escape");
  await expect(resume).toHaveCount(2);
  await removeItems(page, ids);
});

test("Resume now in the status line shows the spinner while the request runs", async ({ page }) => {
  await page.goto("/inbox");
  const line = page.getByText(/antigravity paused until/).locator("..");
  const held = await hold(page, "**/api/pauses/*/resume", "POST");

  await checkPending(line.getByRole("button", { name: "Resume now" }), held);
  await expect(page.getByText("The server failed.")).toBeVisible();
});

test("the status line shows each pause, and Resume now ends the pause of its Harness", async ({
  page,
}) => {
  await page.route("**/api/pauses", (route) =>
    route.fulfill({
      json: {
        data: [
          {
            harness: "antigravity",
            pausedUntil: "2026-09-28T12:00:00Z",
            reason: "",
            users: [roleUser],
          },
          { harness: "devin", pausedUntil: "2026-09-29T08:30:00Z", reason: "", users: [roleUser] },
        ],
      },
    }),
  );
  const resumed: string[] = [];
  await page.route("**/api/pauses/*/resume", (route) => {
    resumed.push(new URL(route.request().url()).pathname);
    return route.fulfill({ json: { record: "" } });
  });
  await page.goto("/workstreams");
  const antigravity = page.getByText(/^antigravity paused until Sep 28, 12:00\sPM$/);
  const devin = page.getByText(/^devin paused until Sep 29, 08:30\sAM$/);
  await expect(antigravity).toBeVisible();
  await expect(devin).toBeVisible();

  await devin.locator("..").getByRole("button", { name: "Resume now" }).click();

  await expect.poll(() => resumed).toEqual(["/api/pauses/devin/resume"]);
});

test("the status line shows only the pause that a Role or a session uses", async ({ page }) => {
  await page.route("**/api/pauses", (route) =>
    route.fulfill({
      json: {
        data: [
          {
            harness: "antigravity",
            pausedUntil: "2026-09-28T12:00:00Z",
            reason: "",
            users: [roleUser],
          },
          { harness: "devin", pausedUntil: "2026-09-29T08:30:00Z", reason: "", users: [] },
        ],
      },
    }),
  );
  await page.goto("/workstreams");

  await expect(page.getByText(/^antigravity paused until Sep 28, 12:00\sPM$/)).toBeVisible();
  await expect(page.getByText(/devin paused until/)).toHaveCount(0);
});

test("the status line shows the time since the network was lost", async ({ page }) => {
  await page.route("**/api/network", (route) =>
    route.fulfill({ json: { data: { lostAt: "2026-09-28T12:00:00Z" } } }),
  );
  await page.goto("/workstreams");

  await expect(
    page.getByText(/^No network since Sep 28, 12:00\sPM\. Mobius waits for the network\.$/),
  ).toBeVisible();
});

test("the status line shows each CI stop with its task issue, and drops it when the stop ends", async ({
  page,
}) => {
  const stop = {
    repository: "owner/shop",
    branch: "main",
    workflow: "ci",
    runUrl: "https://github.com/owner/shop/actions/runs/1",
    issue: 30,
    issueUrl: "https://github.com/owner/shop/issues/30",
  };
  let stops = [stop];
  await page.route("**/api/ci-stops", (route) => route.fulfill({ json: { data: stops } }));
  await page.goto("/workstreams");
  const banner = page.getByText("Dispatch stopped in owner/shop: CI fails on main").locator("..");
  await expect(banner.getByText('The workflow "ci" fails.')).toBeVisible();
  await expect(banner.getByRole("link", { name: "#30" })).toHaveAttribute(
    "href",
    "https://github.com/owner/shop/issues/30",
  );

  stops = [];
  await page.reload();

  await expect(page.getByText("Dispatch stopped in owner/shop: CI fails on main")).toBeHidden();
});

test("the status line of a phone shows a CI stop below the organization switch, and only in the organization of the stop", async ({
  page,
}) => {
  const stop = {
    repository: "plants/garden",
    branch: "main",
    workflow: "ci",
    runUrl: "https://github.com/plants/garden/actions/runs/1",
    issue: 31,
    issueUrl: "https://github.com/plants/garden/issues/31",
  };
  const banner = page.getByText("Dispatch stopped in plants/garden: CI fails on main");
  const organization = (name: string) =>
    page.getByRole("button", { name }).filter({ visible: true });
  await page.route("**/api/ci-stops", (route) => route.fulfill({ json: { data: [stop] } }));
  await page.setViewportSize({ width: 390, height: 844 });

  const stopsRead = page.waitForResponse("**/api/ci-stops");
  await page.goto("/workstreams");
  await stopsRead;
  await expect(organization("owner")).toBeVisible();
  await expect(banner).toBeHidden();

  await organization("owner").click();
  await page.getByRole("menuitemradio", { name: "plants" }).click();
  await expect(banner).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toBeHidden();
  const switchBox = await organization("plants").boundingBox();
  const bannerBox = await banner.boundingBox();
  expect(bannerBox?.y ?? 0).toBeGreaterThanOrEqual(
    (switchBox?.y ?? 999) + (switchBox?.height ?? 999),
  );

  await organization("plants").click();
  await page.getByRole("menuitemradio", { name: "owner" }).click();
  await expect(banner).toBeHidden();
});

test("a tap on Dismiss disables the button of the row", async ({ page }) => {
  await page.route("**/api/inbox", (route) =>
    route.fulfill({
      json: {
        data: [
          {
            id: 5,
            kind: "Lead failed",
            dismissedAt: null,
            action: null,
            answer: "",
            blockingTodos: [],
            mergeRefusal: "",
            merging: false,
            mergeQueuePlace: null,
            mergeQueueSize: 0,
            todo: null,
            withdrawn: false,
            questions: [],
            organization: "owner",
            repository: "owner/shop",
            workstreamRepository: "owner/shop",
            workstream: 12,
            issue: 12,
            time: "2026-09-28T09:30:00Z",
            title: "",
            reason: "The Lead did not get your message",
            text: "Start the work.",
            link: "",
            pullRequest: 0,
            pullRequestUrl: "",
            reportUrl: "",
          },
        ],
      },
    }),
  );
  await page.goto("/inbox");
  const dismiss = page.getByRole("main").getByRole("button", { name: "Dismiss" });
  const held = await hold(page, "**/api/inbox/*/dismiss", "POST");

  await dismiss.click();
  await expect(dismiss).toBeDisabled();
  await expect(spinner(dismiss)).toBeVisible();
  held.release();
  await expect(dismiss).toBeEnabled();
});

test("Start in the Tasks list shows the spinner in place of the icon", async ({ page }) => {
  await page.goto("/api/github/user-callback?code=user-code");
  await page.goto("/workstreams/plants/garden/19");
  await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
  const held = await hold(page, "**/api/repositories/*/*/issues/*/start", "POST");
  const start = page.getByRole("button", { name: "Start #70" });

  await checkPending(start, held);
  await expect(start.locator("svg")).toHaveCount(1);
});

test("The Tasks list shows Start for a task with the state triage", async ({ page }) => {
  await page.route("**/api/workstreams/*/*/*/tasks", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { data: { number: number; state: string }[] };
    for (const line of body.data) {
      if (line.number === 70) {
        line.state = "triage";
      }
    }
    await route.fulfill({ response, json: body });
  });
  await page.goto("/api/github/user-callback?code=user-code");
  await page.goto("/workstreams/plants/garden/19");
  await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();

  await expect(page.getByText("triage", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Start #70" })).toBeVisible();
});

test("Stop in the chat shows the spinner while the request runs", async ({ page }) => {
  await page.route("**/api/chat?*", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { data: { writing: boolean; stoppable: boolean } };
    body.data.writing = true;
    body.data.stoppable = true;
    await route.fulfill({ response, json: body });
  });
  await page.goto("/workstreams/owner/shop/12");
  const held = await hold(page, "**/api/chat/stop", "POST");

  await checkPending(
    page.getByRole("main").getByRole("button", { name: "Stop the reply", exact: true }),
    held,
  );
  await expect(page.getByRole("main").getByText("The server failed.")).toBeVisible();
});

test("Log out in Devices shows the spinner while the request runs", async ({ page }) => {
  await page.goto("/devices");
  const held = await hold(page, "**/api/devices/*", "DELETE");

  await checkPending(page.getByRole("button", { name: "Log out" }).first(), held);
  await expect(page.getByRole("main").getByText("The server failed.")).toBeVisible();
});

test("Cancel upgrade shows the spinner while the request runs", async ({ page }) => {
  await page.route("**/api/drain", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ json: { data: { on: true, waiting: 2 } } })
      : route.fallback(),
  );
  await page.goto("/workstreams");
  const held = await hold(page, "**/api/upgrade", "DELETE");

  await checkPending(
    page.getByRole("button", { name: "Cancel upgrade" }).filter({ visible: true }),
    held,
  );
  await expect(page.getByText("The server failed.").filter({ visible: true })).toBeVisible();
});
