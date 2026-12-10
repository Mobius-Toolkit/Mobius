import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { waitForEvergreen } from "./evergreen.js";
import { buttonNames } from "./buttons.js";
import { pasteImage, png } from "./images.js";
import { longTaskTitle, routeLongTask } from "./long-task.js";
import { fakeMicrophone } from "./microphone.js";
import { addStoppedItems, removeItems } from "./stopped-items.js";
import {
  coordinatorFailedItem,
  inboxRoute,
  leadActionItem,
  longTitle,
  longTitleItem,
  otherItems,
  routeInboxItems,
  stoppedItems,
} from "./stops.js";
import { showBrief } from "./selection.js";
import { cancelDrain } from "./upgrade.js";

const phone = { width: 390, height: 844 };
const shop = "/workstreams/owner/shop/12";
const picture = /^Picture \d+ of /;
const started = /^(ready|waits for start_implementer|queued|working)$/;

// The next poll dispatches an issue that started. The call puts the issue back in its first state.
async function undoDispatch(page: Page, issue: number, label = "") {
  const response = await page.request.delete(
    `/e2e/dispatches/plants/garden/${issue}?label=${label}`,
  );
  expect(response.ok()).toBe(true);
}

async function logIn(page: Page) {
  await page.goto("/github");
  await page.getByLabel("Access password").fill("correct horse");
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page.getByLabel("Access password")).toBeHidden();
  await cancelDrain(page);
}

test.beforeEach(({ page }) => logIn(page));

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

// The session cookie is Secure. The browser sends it to 127.0.0.1 over HTTP, but the API requests of Playwright do
// not.
async function get<T>(page: Page, path: string) {
  const body = (await page.evaluate(
    `fetch(${JSON.stringify(path)}).then((response) => response.json())`,
  )) as { data: T };
  return body.data;
}

async function detailsStatus(page: Page) {
  return page.evaluate(() =>
    fetch("/api/workstreams/plants/garden/30/details").then((response) => response.status),
  );
}

// The texts of the Owner messages that the server has in the Lead chat of owner/shop#12.
async function sent(page: Page) {
  const chat = await get<{ messages: { author: string; text: string }[] }>(
    page,
    "/api/chat?organization=owner&repository=owner/shop&workstream=12",
  );
  return chat.messages
    .filter((message) => message.author === "Owner")
    .map((message) => message.text);
}

// The image counts of the Owner messages that the server has in the Lead chat of owner/shop#12, with their texts.
async function sentImages(page: Page) {
  const chat = await get<{ messages: { author: string; text: string; images: number }[] }>(
    page,
    "/api/chat?organization=owner&repository=owner/shop&workstream=12",
  );
  return chat.messages
    .filter((message) => message.author === "Owner")
    .map((message) => `${message.text}:${message.images}`);
}

async function unread(page: Page, workstream: number) {
  const chats = await get<{ repository: string; workstream: number; count: number }[]>(
    page,
    "/api/unread",
  );
  return (
    chats.find((chat) => chat.repository === "plants/garden" && chat.workstream === workstream)
      ?.count ?? 0
  );
}

// The tests have no DOM types, so the check is a script. It tells if the chat scrolls and shows the message with text
// at its top, or shows its end.
const shows = (text: string, place: "top" | "end") => `(() => {
  const message = [...document.querySelectorAll('[data-message]')].find((element) => element.textContent.includes(${JSON.stringify(text)}))
  const list = message?.parentElement
  if (!list || list.scrollHeight <= list.clientHeight) {
    return false
  }
  return ${
    place === "top"
      ? "Math.abs(message.getBoundingClientRect().top - list.getBoundingClientRect().top) < 5"
      : "list.scrollHeight - list.scrollTop - list.clientHeight < 5"
  }
})()`;

async function say(page: Page, text: string) {
  await page.evaluate(`(() => {
    const form = new FormData()
    form.append('organization', 'owner')
    form.append('repository', 'owner/shop')
    form.append('workstream', '14')
    form.append('id', crypto.randomUUID())
    form.append('text', ${JSON.stringify(text)})
    return fetch('/api/chat/messages', { method: 'POST', body: form })
  })()`);
}

const runningLeads = async (page: Page) =>
  (
    await get<{ role: string; endedAt: string | null }[]>(
      page,
      "/api/workstreams/owner/shop/14/agents",
    )
  ).filter((agent) => agent.role === "lead_chat" && agent.endedAt === null).length;

const leadRow = (page: Page) =>
  page.getByRole("main").getByRole("button", { name: /Lead chat session/ });

// The fake agent is busy for some seconds before its reply, so the new Lead session of owner/shop#14 runs while the
// log opens. The Lead session of a test ends before the next test starts. These tests come first, because the later
// tests leave Lead sessions that run, and no slot is free for a new Lead.
test.describe("the agent log of a running Lead", () => {
  const seasonal = "/workstreams/owner/shop/14";
  test.afterEach(async ({ page }) => {
    await expect.poll(() => runningLeads(page), { timeout: 15_000 }).toBe(0);
  });

  test("the side panel shows a new entry with no reload", async ({ page }) => {
    await page.goto(seasonal);
    await page.getByRole("tab", { name: "Agents" }).filter({ visible: true }).click();
    const tree = page.getByRole("complementary");
    await say(page, "Which tulips sell best?");
    await tree
      .getByRole("button", { name: /Lead chat session/ })
      .filter({ hasNotText: "stopped" })
      .click();
    await page.evaluate("window.sameDocument = true");
    await expect(tree.getByText("Yellow tulips sell best.")).toBeVisible({ timeout: 15_000 });
    expect(await page.evaluate("window.sameDocument")).toBe(true);
  });

  test("the agents page shows a new entry with no reload", async ({ page }) => {
    await page.goto("/agents");
    await say(page, "Which daisies sell best?");
    await leadRow(page).filter({ hasText: "Workstream #14" }).click();
    await page.evaluate("window.sameDocument = true");
    await expect(page.getByRole("main").getByText("White daisies sell best.")).toBeVisible({
      timeout: 15_000,
    });
    expect(await page.evaluate("window.sameDocument")).toBe(true);
  });

  test("the log shows the entries that arrived while the same live connection was down", async ({
    page,
  }) => {
    await page.addInitScript(`
      window.lostTranscripts = false;
      window.sources = [];
      const add = EventSource.prototype.addEventListener;
      EventSource.prototype.addEventListener = function (type, listener, options) {
        if (this.url.endsWith('/transcript/events') && !window.sources.includes(this)) {
          window.sources.push(this);
        }
        if (type === 'transcript') {
          return add.call(this, type, (event) => {
            if (!window.lostTranscripts) {
              listener(event);
            }
          }, options);
        }
        return add.call(this, type, listener, options);
      };
    `);
    await page.goto("/agents");
    const main = page.getByRole("main");
    await say(page, "Which poppies sell best?");
    await leadRow(page).filter({ hasText: "Workstream #14" }).click();
    await page.evaluate("window.lostTranscripts = true");

    await expect.poll(() => runningLeads(page), { timeout: 15_000 }).toBe(0);
    await expect(main.getByText("Orange poppies sell best.")).toBeHidden();

    await page.evaluate(`window.lostTranscripts = false;
      window.sources.forEach((source) => source.dispatchEvent(new Event('open')))`);
    await expect(main.getByText("Orange poppies sell best.")).toBeVisible();
  });

  test("the log shows the entries that arrived while the live connection was down", async ({
    page,
  }) => {
    await page.addInitScript(`
      window.sources = [];
      const add = EventSource.prototype.addEventListener;
      EventSource.prototype.addEventListener = function (type, listener, options) {
        if (this.url.endsWith('/transcript/events') && !window.sources.includes(this)) {
          window.sources.push(this);
        }
        return add.call(this, type, listener, options);
      };
    `);
    await page.goto("/agents");
    const main = page.getByRole("main");
    await say(page, "Which lilies sell best?");
    await leadRow(page).filter({ hasText: "Workstream #14" }).click();
    await page.evaluate("window.sameDocument = true");
    let refused = 0;
    const live = /\/api\/(events|agents\/\d+\/transcript\/events)$/;
    await page.route(live, (route) => {
      refused++;
      return route.abort();
    });
    await page.evaluate(`window.sources.forEach((source) => source.close());
      window.dispatchEvent(new Event('online'))`);
    await expect.poll(() => refused).toBeGreaterThan(0);

    await expect.poll(() => runningLeads(page), { timeout: 15_000 }).toBe(0);
    await expect(main.getByText("Pink lilies sell best.")).toBeHidden();

    await page.unroute(live);
    await page.evaluate("window.dispatchEvent(new Event('online'))");
    await expect(main.getByText("Pink lilies sell best.")).toBeVisible();
    expect(await page.evaluate("window.sameDocument")).toBe(true);
  });
});

test("Enter sends, and Shift+Enter adds a line on a desktop", async ({ page }) => {
  await page.goto(shop);
  const input = page.getByLabel("Message to the Lead");
  await expect(input).toBeEditable();
  await input.pressSequentially("one");
  await input.press("Shift+Enter");
  await input.pressSequentially("two");
  await input.press("Enter");
  await expect.poll(() => sent(page)).toContain("one\ntwo");
  await expect(input).toHaveValue("");
});

const fontSize = (selector: string) =>
  `parseFloat(getComputedStyle(document.querySelector('${selector}')).fontSize)`;

test("the chat text is 14px, and the chat input is at least 16px on a phone", async ({ page }) => {
  await page.goto(shop);
  await expect(page.locator("[data-message]").first()).toBeVisible();
  expect(await page.evaluate(fontSize("[data-message] p"))).toBe(14);
  expect(await page.evaluate(fontSize("textarea"))).toBe(14);
  await page.setViewportSize(phone);
  expect(await page.evaluate(fontSize("[data-message] p"))).toBe(14);
  expect(await page.evaluate(fontSize("textarea"))).toBeGreaterThanOrEqual(16);
});

test.describe("images", () => {
  test("a pasted image and an uploaded image show, and the Owner removes one", async ({ page }) => {
    await page.goto(shop);
    const main = page.getByRole("main");
    await pasteImage(page, await png(page, 40, 30, "red"));
    await expect(main.getByRole("img", { name: "Image 1" })).toBeVisible();
    await main.locator("input[type=file]").setInputFiles({
      name: "photo.png",
      mimeType: "image/png",
      buffer: await png(page, 40, 30, "blue"),
    });
    await expect(main.getByRole("img", { name: "Image 2" })).toBeVisible();
    await main.getByRole("button", { name: "Remove image 1" }).click();
    await expect(main.getByRole("img", { name: "Image 1" })).toBeVisible();
    await expect(main.getByRole("img", { name: "Image 2" })).toBeHidden();
  });

  test("a message with an image and a message with only an image reach the server", async ({
    page,
  }) => {
    await page.goto(shop);
    const main = page.getByRole("main");
    const input = page.getByLabel("Message to the Lead");
    await input.fill("with image");
    await pasteImage(page, await png(page, 40, 30, "red"));
    await expect(main.getByRole("img", { name: "Image 1" })).toBeVisible();
    await main.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(() => sentImages(page)).toContain("with image:1");
    await expect(main.getByRole("img", { name: "Image 1" })).toBeHidden();

    const image = await png(page, 40, 30, "green");
    await main.locator("input[type=file]").setInputFiles([
      { name: "one.png", mimeType: "image/png", buffer: image },
      { name: "two.png", mimeType: "image/png", buffer: image },
    ]);
    await expect(main.getByRole("img", { name: "Image 2" })).toBeVisible();
    await main.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(() => sentImages(page)).toContain(":2");
    await expect(main.getByRole("img", { name: "Image 1" })).toBeHidden();
  });

  test("the history shows the images of a message after a reload", async ({ page }) => {
    await page.goto("/workstreams/plants/garden/25");
    const main = page.getByRole("main");
    const withText = main.locator("[data-message]", { hasText: "This is the new plan page." });
    const onlyImage = main
      .locator("[data-message]")
      .filter({ has: page.getByRole("img", { name: picture }) })
      .last();
    for (const [message, count] of [
      [withText, 2],
      [onlyImage, 1],
    ] as const) {
      const pictures = message.getByRole("img", { name: picture });
      await expect(pictures).toHaveCount(count);
      for (let position = 0; position < count; position++) {
        await expect(pictures.nth(position)).toHaveJSProperty("naturalWidth", 200);
      }
    }
    await expect(onlyImage.locator(":scope > *")).toHaveCount(2);
    await expect(onlyImage.getByRole("img", { name: "Stored, waits for the agent" })).toBeVisible();
    await page.reload();
    await expect(withText.getByRole("img", { name: picture })).toHaveCount(2);
    await expect(withText.getByRole("img", { name: picture }).first()).toHaveJSProperty(
      "naturalWidth",
      200,
    );
  });

  test("a sent message shows its images in the history with no reload", async ({ page }) => {
    await page.goto(shop);
    const main = page.getByRole("main");
    await main.getByLabel("Message to the Lead").fill("Live images");
    await pasteImage(page, await png(page, 40, 30, "red"));
    await pasteImage(page, await png(page, 40, 30, "green"));
    await expect(main.getByRole("img", { name: "Image 2" })).toBeVisible();
    await main.getByRole("button", { name: "Send", exact: true }).click();
    const message = main.locator("[data-message]", { hasText: "Live images" });
    const pictures = message.getByRole("img", { name: picture });
    await expect(pictures).toHaveCount(2);
    await expect(pictures.first()).toHaveJSProperty("naturalWidth", 40);
    await expect(pictures.last()).toHaveJSProperty("naturalWidth", 40);
  });

  test("the images of a refused message stay in the queued message, not in the input", async ({
    page,
  }) => {
    await page.goto(shop);
    const main = page.getByRole("main");
    await page.route("/api/chat/messages", (route) =>
      route.fulfill({ status: 400, json: { error: "The image is too large." } }),
    );
    await pasteImage(page, await png(page, 40, 30, "red"));
    await main.getByRole("button", { name: "Send", exact: true }).click();
    const queued = main.locator("[data-queued]");
    await expect(queued.getByText("The image is too large.")).toBeVisible();
    await expect(queued.getByRole("img", { name: "Picture 1 of an unsent message" })).toBeVisible();
    await expect(main.getByRole("img", { name: "Image 1" })).toBeHidden();
  });

  test("a paste with text and an image keeps the default paste", async ({ page }) => {
    await page.goto(shop);
    const main = page.getByRole("main");
    const notCanceled = await pasteImage(page, await png(page, 40, 30, "red"), "cells");
    expect(notCanceled).toBe(true);
    await expect(main.getByRole("img", { name: "Image 1" })).toBeHidden();
  });

  test("a second add while the first scales an image still gets the error at 4 images", async ({
    page,
  }) => {
    await page.goto(shop);
    const main = page.getByRole("main");
    const image = await png(page, 40, 30, "red");
    const files = [1, 2, 3].map((n) => ({
      name: `${n}.png`,
      mimeType: "image/png",
      buffer: image,
    }));
    await main.locator("input[type=file]").setInputFiles(files);
    await expect(main.getByRole("img", { name: "Image 3" })).toBeVisible();
    await main.locator("input[type=file]").setInputFiles({
      name: "large.png",
      mimeType: "image/png",
      buffer: await png(page, 3136, 1000, "red"),
    });
    await pasteImage(page, image);
    await expect(main.getByRole("img", { name: "Image 4" })).toBeVisible();
    await expect(main.getByRole("img", { name: "Image 5" })).toBeHidden();
    await expect(main.getByText("A message has at most 4 images.")).toBeVisible();
  });

  test("a message has at most 4 images", async ({ page }) => {
    await page.goto(shop);
    const main = page.getByRole("main");
    const image = await png(page, 40, 30, "red");
    const files = [1, 2, 3, 4, 5].map((n) => ({
      name: `${n}.png`,
      mimeType: "image/png",
      buffer: image,
    }));
    await main.locator("input[type=file]").setInputFiles(files);
    await expect(main.getByText("A message has at most 4 images.")).toBeVisible();
    await expect(main.getByRole("img", { name: "Image 4" })).toBeVisible();
    await expect(main.getByRole("img", { name: "Image 5" })).toBeHidden();
    await pasteImage(page, image);
    await expect(main.getByText("A message has at most 4 images.")).toBeVisible();
    await expect(main.getByRole("img", { name: "Image 5" })).toBeHidden();
  });

  test("an image of another type gets an error, and a large image is scaled down", async ({
    page,
  }) => {
    await page.goto(shop);
    const main = page.getByRole("main");
    await main.locator("input[type=file]").setInputFiles({
      name: "notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("notes"),
    });
    await expect(main.getByText("notes.txt is not a PNG, JPEG, GIF or WebP image.")).toBeVisible();
    await expect(main.getByRole("img", { name: "Image 1" })).toBeHidden();

    await main.locator("input[type=file]").setInputFiles({
      name: "large.png",
      mimeType: "image/png",
      buffer: await png(page, 3136, 1000, "red"),
    });
    await expect(main.getByRole("img", { name: "Image 1" })).toHaveJSProperty("naturalWidth", 1568);
  });
});

test.describe("on a touch screen", () => {
  test.use({ viewport: phone, isMobile: true, hasTouch: true });

  test("does not focus the chat input when a chat opens", async ({ page }) => {
    for (const path of ["/chat", shop]) {
      await page.goto(path);
      const input = page.getByLabel(/^Message to the /);
      await expect(input).toBeEditable();
      await expect(input).not.toBeFocused();
    }
  });

  test("Enter adds a line, and only Send sends", async ({ page }) => {
    await page.goto(shop);
    const input = page.getByLabel("Message to the Lead");
    await expect(input).toBeEditable();
    await input.pressSequentially("three");
    await input.press("Enter");
    await input.pressSequentially("four");
    await expect(input).toHaveValue("three\nfour");
    await page.getByRole("button", { name: "Send", exact: true }).tap();
    await expect.poll(() => sent(page)).toContain("three\nfour");
    expect(await sent(page)).not.toContain("three");
  });

  test("two taps on Send in one turn send one message, and the buttons are easy to tap", async ({
    page,
  }) => {
    await page.goto(shop);
    const input = page.getByLabel("Message to the Lead");
    const send = page.getByRole("button", { name: "Send", exact: true });
    await expect(input).toBeEditable();
    await input.pressSequentially("double");
    await expect(input).toHaveValue("double");
    await page.evaluate(
      "for (let n = 0; n < 2; n++) document.querySelector('main form button[type=submit]').click()",
    );
    await expect.poll(() => sent(page)).toContain("double");
    await input.pressSequentially("after");
    await send.tap();
    await expect.poll(() => sent(page)).toContain("after");
    expect((await sent(page)).filter((text) => text === "double")).toHaveLength(1);
    expect(
      await page.evaluate(`(() => {
        const field = document.querySelector('main form textarea').getBoundingClientRect()
        const buttons = [...document.querySelectorAll('main form button')]
        return buttons.length > 0 && buttons.every((button) => {
          const box = button.getBoundingClientRect()
          return box.height >= 40 && box.top >= field.bottom
        })
      })()`),
    ).toBe(true);

    // The text that the Owner writes while a message goes to the server stays in the input.
    const held: Route[] = [];
    await page.route("/api/chat/messages", (route) => {
      held.push(route);
    });
    await input.pressSequentially("hello");
    await send.tap();
    await expect(input).toHaveValue("");
    await input.pressSequentially("more");
    await expect.poll(() => held.length).toBe(1);
    await held[0].continue();
    await expect.poll(() => sent(page)).toContain("hello");
    await expect(input).toHaveValue("more");
    await send.tap();
    await expect.poll(() => held.length).toBe(2);
    await held[1].continue();
    await expect.poll(() => sent(page)).toContain("more");

    // When the server refuses the message, the input keeps the new text.
    await input.pressSequentially("lost");
    await send.tap();
    await expect(input).toHaveValue("");
    await input.pressSequentially("!");
    await expect.poll(() => held.length).toBe(3);
    await held[2].fulfill({ status: 500, json: { error: "The send failed." } });
    await expect(page.locator("[data-queued]").getByText("The send failed.")).toBeVisible();
    await expect(input).toHaveValue("!");
    expect(await sent(page)).not.toContain("lost");
  });

  test("one tap on Send sends while the input has the focus", async ({ page }) => {
    await page.goto(shop);
    const input = page.getByLabel("Message to the Lead");
    await input.tap();
    await page.keyboard.type("one tap");
    await expect(input).toBeFocused();
    await page.getByRole("button", { name: "Send", exact: true }).tap();
    await expect.poll(() => sent(page)).toContain("one tap");
    expect((await sent(page)).filter((text) => text === "one tap")).toHaveLength(1);
    await expect(input).toBeFocused();
  });
});

const queued = (page: Page) => page.getByRole("main").locator("[data-queued]");

test.describe("the send queue", () => {
  const messages = "/api/chat/messages";

  // The time of the next try is the fixed time of the page plus the wait, so it is the same in each run.
  test.beforeEach(({ page }) => page.clock.setFixedTime("2026-10-15T12:00:00Z"));

  test("a message shows at once, and the input is free while it waits", async ({ page }) => {
    await page.goto(shop);
    const input = page.getByLabel("Message to the Lead");
    const held: Route[] = [];
    await page.route(messages, (route) => {
      held.push(route);
    });
    await input.fill("Queue one");
    await input.press("Enter");
    await expect(input).toHaveValue("");
    await expect(queued(page)).toHaveCount(1);
    await expect(queued(page).getByText("Queue one")).toBeVisible();
    await expect(queued(page).getByRole("img", { name: "Not sent yet" })).toBeVisible();
    await expect.poll(() => held.length).toBe(1);

    await input.fill("Queue two");
    await input.press("Enter");
    await expect(queued(page)).toHaveCount(2);
    expect(held).toHaveLength(1);
    await held[0].continue();
    await expect.poll(() => held.length).toBe(2);
    await held[1].continue();
    await expect.poll(() => sent(page)).toContain("Queue two");
    const texts = await sent(page);
    expect(texts.indexOf("Queue one")).toBeLessThan(texts.indexOf("Queue two"));
    await expect(page.locator("[data-message]", { hasText: "Queue one" })).toHaveCount(1);
    await expect(page.locator("[data-message]", { hasText: "Queue two" })).toHaveCount(1);
    await expect(queued(page)).toHaveCount(0);
  });

  test("a failed send shows the error and the next try, and Retry now sends it", async ({
    page,
  }) => {
    await page.goto(shop);
    const input = page.getByLabel("Message to the Lead");
    let fail = true;
    await page.route(messages, (route) =>
      fail ? route.fulfill({ status: 500, json: { error: "The send failed." } }) : route.continue(),
    );
    await input.fill("Retry me");
    await input.press("Enter");
    const message = queued(page);
    await expect(message.getByRole("img", { name: "Send failed" })).toBeVisible();
    await expect(message.getByText("The send failed.")).toBeVisible();
    await expect(message.getByText(/Next try at 12:00:02\sPM/)).toBeVisible();
    await expect(input).toHaveValue("");
    fail = false;
    await message.getByRole("button", { name: "Retry now" }).click();
    await expect.poll(() => sent(page)).toContain("Retry me");
    await expect(queued(page)).toHaveCount(0);
    await expect(page.locator("[data-message]", { hasText: "Retry me" })).toHaveCount(1);
  });

  test("the waits grow to 5 and 10 seconds", async ({ page }) => {
    await page.goto(shop);
    await page.route(messages, (route) => route.abort());
    await page.getByLabel("Message to the Lead").fill("Never stored");
    await page.getByLabel("Message to the Lead").press("Enter");
    await expect(queued(page).getByText(/Next try at 12:00:02\sPM/)).toBeVisible();
    await expect(queued(page).getByText(/Next try at 12:00:05\sPM/)).toBeVisible({
      timeout: 10_000,
    });
    await expect(queued(page).getByText(/Next try at 12:00:10\sPM/)).toBeVisible({
      timeout: 15_000,
    });
  });

  test("the queue stays after a reload and keeps sending", async ({ page }) => {
    await page.goto(shop);
    await page.route(messages, (route) => route.abort());
    await page.getByLabel("Message to the Lead").fill("After reload");
    await page.getByLabel("Message to the Lead").press("Enter");
    await expect(queued(page).getByText("Next try at")).toBeVisible();
    await page.unroute(messages);
    await page.reload();
    await expect.poll(() => sent(page)).toContain("After reload");
    await expect(queued(page)).toHaveCount(0);
    await expect(page.locator("[data-message]", { hasText: "After reload" })).toHaveCount(1);
  });

  test("Delete removes a message that the server did not store", async ({ page }) => {
    await page.goto(shop);
    await page.route(messages, (route) =>
      route.fulfill({ status: 500, json: { error: "The send failed." } }),
    );
    const input = page.getByLabel("Message to the Lead");
    await input.fill("Delete me");
    await input.press("Enter");
    await input.fill("Wait behind");
    await input.press("Enter");
    await expect(queued(page)).toHaveCount(2);
    await expect(queued(page).first().getByText("Next try at")).toBeVisible();
    await queued(page).first().getByRole("button", { name: "Delete the message" }).click();
    await expect(queued(page)).toHaveCount(1);
    await expect(queued(page).getByText("Delete me")).toBeHidden();
    await queued(page).getByRole("button", { name: "Delete the message" }).click();
    await expect(queued(page)).toHaveCount(0);
    await page.reload();
    await expect(page.locator("[data-message]").first()).toBeVisible();
    await expect(queued(page)).toHaveCount(0);
    expect(await sent(page)).not.toContain("Delete me");
  });

  test("the input keeps its text and images while a message fails", async ({ page }) => {
    await page.goto(shop);
    const input = page.getByLabel("Message to the Lead");
    await page.route(messages, (route) =>
      route.fulfill({ status: 500, json: { error: "The send failed." } }),
    );
    await input.fill("Fails");
    await input.press("Enter");
    await input.fill("Draft text");
    await pasteImage(page, await png(page, 40, 30, "red"));
    await expect(queued(page).getByText("The send failed.")).toBeVisible();
    await expect(input).toHaveValue("Draft text");
    await expect(page.getByRole("main").getByRole("img", { name: "Image 1" })).toBeVisible();
  });
});

test("a new message scrolls the chat to its end", async ({ page }) => {
  for (const [device, size] of [
    ["desktop", undefined],
    ["phone", phone],
  ] as const) {
    if (size) {
      await page.setViewportSize(size);
    }
    await page.goto(shop);
    // The chat shows its messages after the live connection opens.
    await expect(page.locator("[data-message]").first()).toBeVisible();
    await page.evaluate(`(async () => {
      for (let n = 0; n < 20; n++) {
        const form = new FormData()
        form.append('organization', 'owner')
        form.append('repository', 'owner/shop')
        form.append('workstream', '12')
        form.append('id', crypto.randomUUID())
        form.append('text', 'spam ${device} ' + n + ' ' + 'word '.repeat(40))
        await fetch('/api/chat/messages', { method: 'POST', body: form })
      }
    })()`);
    await expect.poll(() => page.evaluate(shows(`spam ${device} 19 `, "end"))).toBe(true);
  }
});

test("the chat stays at its end when the input gets taller", async ({ page }) => {
  await page.goto(shop);
  await expect(page.locator("[data-message]").first()).toBeVisible();
  await page.evaluate(`(async () => {
    for (let n = 0; n < 10; n++) {
      const form = new FormData()
      form.append('organization', 'owner')
      form.append('repository', 'owner/shop')
      form.append('workstream', '12')
      form.append('id', crypto.randomUUID())
      form.append('text', 'tall ' + n + ' ' + 'word '.repeat(40))
      await fetch('/api/chat/messages', { method: 'POST', body: form })
    }
  })()`);
  await expect.poll(() => page.evaluate(shows("tall 9 ", "end"))).toBe(true);
  const main = page.getByRole("main");
  await pasteImage(page, await png(page, 40, 30, "red"));
  await expect(main.getByRole("img", { name: "Image 1" })).toBeVisible();
  await expect.poll(() => page.evaluate(shows("tall 9 ", "end"))).toBe(true);
  await page.getByLabel("Message to the Lead").fill("one\ntwo\nthree\nfour\nfive\nsix");
  await expect.poll(() => page.evaluate(shows("tall 9 ", "end"))).toBe(true);
});

test("the list shows no message while the chat waits for the older page of its first unread message", async ({
  page,
}) => {
  await page.route("**/api/chat/seen", (route) => route.fulfill({ status: 204 }));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/chat?*before=*", async (route) => {
    await gate;
    await route.fallback();
  });
  await page.goto(seeds);
  const main = page.getByRole("main");
  await expect(main.locator("[data-ready]")).toHaveAttribute("data-ready", "false");
  await expect(main.locator("[data-message]").first()).toBeHidden();
  release();
  await expect.poll(() => page.evaluate(shows("Seed note 16.", "top"))).toBe(true);
  await expect(main.getByText("Seed note 16.")).toBeVisible();
});

test("the list shows its messages when the unread read fails", async ({ page }) => {
  await page.route("**/api/unread", (route) => route.fulfill({ status: 500, json: {} }));
  await page.goto(shop);
  const main = page.getByRole("main");
  await expect(main.locator("[data-message]").last()).toBeVisible();
});

test("an event shows folded and muted in the chat, and wraps on a phone", async ({ page }) => {
  const main = page.getByRole("main");
  // The tests have no DOM types, so the checks are scripts.
  const muted = `(() => {
    const event = [...document.querySelectorAll('[data-message]')].find((element) => element.textContent.includes('A comment arrived'))
    const probe = document.createElement('span')
    probe.style.color = 'var(--muted-foreground)'
    document.body.append(probe)
    const color = getComputedStyle(probe).color
    probe.remove()
    return getComputedStyle(event).color === color
  })()`;
  const narrow = `(() => {
    const list = document.querySelector('[data-message]').parentElement
    return list.scrollWidth <= list.clientWidth
  })()`;
  for (const size of [undefined, phone]) {
    if (size) {
      await page.setViewportSize(size);
    }
    await page.goto("/workstreams/plants/garden/25");
    const folded = main.locator("[data-message]", {
      hasText: "A comment arrived",
    });
    const single = main.locator("[data-message]", {
      hasText: "A label changed.",
    });
    const summary = folded.getByRole("button");
    const rest = main.getByText("The rest of the comment.");
    await expect(folded).toBeVisible();
    expect(await page.evaluate(muted)).toBe(true);
    expect(await page.evaluate(narrow)).toBe(true);
    await expect(summary).toHaveAttribute("aria-expanded", "false");
    await expect(summary).toHaveText(/^A comment arrived: word/);
    await expect(rest).toBeHidden();
    await expect(single).toBeVisible();
    await expect(single.getByRole("button")).toHaveCount(0);

    await summary.click();
    await expect(summary).toHaveAttribute("aria-expanded", "true");
    await expect(rest).toBeVisible();
    expect(await page.evaluate(narrow)).toBe(true);
  }
});

const briefBubble = (page: Page) => page.getByRole("region", { name: "Brief" });

test("an empty chat shows the Brief above the text for no messages, with no panel", async ({
  page,
}) => {
  const main = page.getByRole("main");
  await page.goto("/workstreams/plants/garden/18");
  const brief = briefBubble(page);
  await expect(brief.getByText("Cut the old canes in March.")).toBeVisible();
  await expect(brief.locator("strong")).toHaveText("old");
  await expect(brief.getByText("Prune the roses")).toBeVisible();
  await expect(brief.getByRole("button")).toHaveCount(0);
  const empty = main.getByText("No messages. Write to start a chat session.");
  await expect(empty).toBeVisible();
  expect((await brief.boundingBox())?.y ?? 999).toBeLessThan((await empty.boundingBox())?.y ?? 0);
  await expect(page.locator("[data-message]")).toHaveCount(0);
  await expect(main.getByRole("button", { name: "Prune the roses" })).toHaveCount(0);
  // The chat of the next Workstream shows its own Brief.
  await page.getByRole("link", { name: "Mulch the beds" }).click();
  await expect(briefBubble(page).locator("strong").first()).toHaveText("bark");
});

test("Show all opens the full Brief in the bubble, and Show less cuts it again", async ({
  page,
}) => {
  await page.addInitScript(`
    window.appSources = [];
    const add = EventSource.prototype.addEventListener;
    EventSource.prototype.addEventListener = function (type, listener, options) {
      if (this.url.endsWith('/api/events') && !window.appSources.includes(this)) {
        window.appSources.push(this);
      }
      return add.call(this, type, listener, options);
    };
  `);
  await page.setViewportSize({ width: 390, height: 640 });
  await page.goto("/workstreams/plants/garden/19");
  const brief = briefBubble(page);
  const last = brief.getByText("The roses have no bark at their stems.");
  await expect(last).toBeVisible();
  const scrollTop = () => brief.evaluate((element) => element.parentElement?.scrollTop);
  // The cut box clips the last line, and Playwright still counts a clipped element as visible.
  const showsLast = async () => {
    const line = await last.boundingBox();
    const bubble = await brief.boundingBox();
    return (line?.y ?? 0) + (line?.height ?? 0) <= (bubble?.y ?? 0) + (bubble?.height ?? 0);
  };
  await expect.poll(showsLast).toBe(false);
  const first = brief.locator("strong").first();
  await expect(first).toBeInViewport();
  const before = await scrollTop();
  // A click scrolls the button into view by itself, so the test sends the click event.
  await brief.getByRole("button", { name: "Show all" }).dispatchEvent("click");
  await expect.poll(showsLast).toBe(true);
  expect(await scrollTop()).toBe(before);
  // A new Workstream list makes the chat render again, and the render must not scroll to the end.
  const reloaded = page.waitForResponse("**/api/workstreams");
  await page.evaluate(
    `window.appSources.forEach((source) => source.dispatchEvent(new MessageEvent('workstreams', { data: '{}' })))`,
  );
  await reloaded;
  await expect.poll(showsLast).toBe(true);
  expect(await scrollTop()).toBe(before);
  await expect(first).toBeInViewport();
  await brief.getByRole("button", { name: "Show less" }).click();
  await expect.poll(showsLast).toBe(false);
  await page.reload();
  await expect(brief.getByRole("button", { name: "Show all" })).toBeVisible();
});

test("the Coordinator chat shows no Brief", async ({ page }) => {
  await page.goto("/chat");
  await expect(
    page
      .getByText("No messages. Write to start a chat session.")
      .or(page.locator("[data-message]").first()),
  ).toBeVisible();
  await expect(briefBubble(page)).toHaveCount(0);
});

test("the Tasks sheet shows the tabs Tasks, Agents, Details and Recurring, and the top bar opens the Brief", async ({
  page,
}) => {
  await page.setViewportSize(phone);
  await page.goto("/workstreams/plants/garden/19");
  const bar = page.getByRole("banner");
  const brief = bar.getByRole("button", { name: "Brief", exact: true });
  await expect(brief).toBeVisible();
  await expect(brief).toHaveAttribute("title", "Brief");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await brief.click();
  const briefSheet = page.getByRole("dialog", { name: "Brief" });
  await expect(briefSheet.getByText("Put bark on the beds.")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await bar.getByRole("button", { name: "Tasks", exact: true }).click();
  const panel = page.getByRole("dialog");
  await expect(panel.getByRole("tab")).toHaveText(["Tasks", "Agents", "Details", "Recurring"]);
  await expect(panel.getByRole("tab", { name: "Brief" })).toHaveCount(0);
  await expect(panel.getByRole("tab", { name: "Tasks" })).toHaveAttribute("aria-selected", "true");
  await expect(panel.getByRole("tabpanel", { name: "Tasks" })).toBeVisible();
});

test("a Brief change from the workstreams event shows in the open Brief dialog", async ({
  page,
}) => {
  await page.addInitScript(`
    window.appSources = [];
    const add = EventSource.prototype.addEventListener;
    EventSource.prototype.addEventListener = function (type, listener, options) {
      if (this.url.endsWith('/api/events') && !window.appSources.includes(this)) {
        window.appSources.push(this);
      }
      return add.call(this, type, listener, options);
    };
  `);
  await page.goto("/workstreams/plants/garden/18");
  const tab = await showBrief(page);
  await expect(tab.getByText("Cut the old canes in March.")).toBeVisible();
  await page.route("**/api/workstreams", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      data: { repository: string; number: number; brief: string }[];
    };
    for (const workstream of body.data) {
      if (workstream.repository === "plants/garden" && workstream.number === 18) {
        workstream.brief = "Cut the **young** canes in April.";
      }
    }
    await route.fulfill({ response, json: body });
  });
  const reloaded = page.waitForResponse("**/api/workstreams");
  await page.evaluate(
    `window.appSources.forEach((source) => source.dispatchEvent(new MessageEvent('workstreams', { data: '{}' })))`,
  );
  await reloaded;
  await expect(tab.getByText("Cut the young canes in April.")).toBeVisible();
  await expect(tab.getByText("Cut the old canes in March.")).toHaveCount(0);
  await page.unroute("**/api/workstreams");
});

test("a switch to a chat shows its first unread message", async ({ page }) => {
  for (const [size, first, second] of [
    [undefined, [14, "Water the roses"], [15, "Feed the roses"]],
    [phone, [16, "Cut the roses"], [17, "Sell the roses"]],
  ] as const) {
    if (size) {
      await page.setViewportSize(size);
    }
    // A phone has the links to the chats on the Workstreams tab.
    const switchTo = async (title: string) => {
      if (size) {
        await page
          .getByRole("link", { name: "Workstreams", exact: true })
          .filter({ visible: true })
          .click();
      }
      await page.getByRole("link", { name: title }).filter({ visible: true }).click();
    };
    const expectShown = (text: string, place: "top" | "end") =>
      expect.poll(() => page.evaluate(shows(text, place))).toBe(true);

    // The Workstream list can come after the first scroll, and the bubble then mounts above the messages.
    const held: (() => Promise<void>)[] = [];
    await page.route("**/api/workstreams", (route) => {
      held.push(() => route.continue());
    });
    await page.goto(`/workstreams/plants/garden/${first[0]}`);
    await expectShown(`Note 6 of #${first[0]}.`, "top");
    await expect(briefBubble(page)).toHaveCount(0);
    await Promise.all(held.map((release) => release()));
    // The bubble is not a message, so it does not change the first unread message.
    await expect(briefBubble(page)).toBeVisible();
    await page.unroute("**/api/workstreams");
    await expectShown(`Note 6 of #${first[0]}.`, "top");
    // The page marks the messages as seen, and the position stays.
    await expect.poll(() => unread(page, first[0])).toBe(0);
    await expectShown(`Note 6 of #${first[0]}.`, "top");
    await switchTo(second[1]);
    await expectShown(`Note 6 of #${second[0]}.`, "top");
    await expect.poll(() => unread(page, second[0])).toBe(0);
    await expectShown(`Note 6 of #${second[0]}.`, "top");
    await switchTo(first[1]);
    await expectShown(`Note 12 of #${first[0]}.`, "end");
    await switchTo(second[1]);
    await expectShown(`Note 12 of #${second[0]}.`, "end");
  }
});

// The chat of plants/garden#60 has 50 messages in pages of 20, and the Owner saw the first 15. The first test opens the
// chat, and the page marks all messages as seen.
const seeds = "/workstreams/plants/garden/60";

// The tests have no DOM types, so the check is a script. It gives the number of messages in the list.
const messageCount = `document.querySelectorAll('[data-message]').length`;

// The distance of the message with text from the top of the list.
const topOf = (text: string) => `(() => {
  const message = [...document.querySelectorAll('[data-message]')].find((element) => element.textContent.includes(${JSON.stringify(text)}))
  return message.getBoundingClientRect().top - message.parentElement.getBoundingClientRect().top
})()`;

test("a chat opens at the first unread message when it is in an older page", async ({ page }) => {
  await page.goto(seeds);
  await expect.poll(() => page.evaluate(shows("Seed note 16.", "top"))).toBe(true);
  expect(await page.evaluate(messageCount)).toBeGreaterThan(20);
  await expect.poll(() => unread(page, 60)).toBe(0);
  await expect.poll(() => page.evaluate(shows("Seed note 16.", "top"))).toBe(true);
});

test("a chat shows its newest 20 messages", async ({ page }) => {
  for (const size of [undefined, phone]) {
    if (size) {
      await page.setViewportSize(size);
    }
    await page.goto(seeds);
    await expect.poll(() => page.evaluate(shows("Seed note 50.", "end"))).toBe(true);
    expect(await page.evaluate(messageCount)).toBe(20);
    await expect(page.getByText("Seed note 31.")).toBeVisible();
    await expect(page.getByText("Seed note 30.")).toHaveCount(0);
  }
});

test("a scroll up loads older messages and keeps the position", async ({ page }) => {
  await page.goto(seeds);
  await expect.poll(() => page.evaluate(shows("Seed note 50.", "end"))).toBe(true);
  // The scroll starts the load of the older page, and the script reads the place of the message before it ends.
  const scrollToTop = (text: string) =>
    page.evaluate<number>(`(() => {
      const list = document.querySelector('[data-message]').parentElement
      list.scrollTop = 0
      return ${topOf(text)}
    })()`);

  const first = await scrollToTop("Seed note 31.");
  await expect.poll(() => page.evaluate(messageCount)).toBe(40);
  await expect(page.getByText("Seed note 11.")).toBeAttached();
  await expect.poll(() => page.evaluate(topOf("Seed note 31."))).toBe(first);

  const second = await scrollToTop("Seed note 11.");
  await expect.poll(() => page.evaluate(messageCount)).toBe(50);
  await expect.poll(() => page.evaluate(topOf("Seed note 11."))).toBe(second);
  await expect(page.getByText("Seed note 1.")).toBeAttached();
});

test("a scroll up that comes with a layout of the list in the same frame loads older messages", async ({
  page,
}) => {
  await page.goto(seeds);
  await expect.poll(() => page.evaluate(shows("Seed note 50.", "end"))).toBe(true);
  // A change of an attribute that the list watches runs the layout before the scroll event of the frame.
  await page.evaluate(`(() => {
    const list = document.querySelector('[data-message]').parentElement
    list.scrollTop = 0
    list.setAttribute('data-ready', list.dataset.ready)
  })()`);
  await expect.poll(() => page.evaluate(messageCount)).toBeGreaterThan(20);
});

test("the Brief shows at the top of a long chat, after the first page of the history", async ({
  page,
}) => {
  await page.goto(seeds);
  await expect.poll(() => page.evaluate(shows("Seed note 50.", "end"))).toBe(true);
  await expect(briefBubble(page)).toHaveCount(0);
  const scrollToTop = () =>
    page.evaluate(`document.querySelector('[data-message]').parentElement.scrollTop = 0`);

  await scrollToTop();
  await expect.poll(() => page.evaluate(messageCount)).toBe(40);
  await expect(briefBubble(page)).toHaveCount(0);
  await scrollToTop();
  await expect.poll(() => page.evaluate(messageCount)).toBe(50);
  await expect(briefBubble(page).getByText("Sort the seeds by month.")).toBeVisible();
  expect((await briefBubble(page).boundingBox())?.y ?? 999).toBeLessThan(
    (await page.getByText("Seed note 1.").boundingBox())?.y ?? 0,
  );
  expect(await page.evaluate(messageCount)).toBe(50);
});

test("the messages that came while the connection was down show after the reconnect", async ({
  page,
  context,
}) => {
  await page.goto(seeds);
  await expect.poll(() => page.evaluate(shows("Seed note 50.", "end"))).toBe(true);
  await context.setOffline(true);
  await expect(page.getByRole("status")).toHaveText("Offline");
  const added = await page.request.post("/e2e/seed-notes/25");
  expect(added.ok()).toBe(true);
  await context.setOffline(false);
  await expect.poll(() => page.evaluate(messageCount)).toBe(45);
  await expect(page.getByText("Late note 25.")).toBeAttached();
  await expect(page.getByText("Late note 1.")).toBeAttached();
  await expect(page.getByText("Seed note 50.")).toBeAttached();
  await expect(page.getByText("Seed note 30.")).toHaveCount(0);
});

test("the Coordinator chat stays open after its actions", async ({ page }) => {
  const input = page.getByLabel("Message to the Coordinator");
  const send = page.getByRole("button", { name: "Send", exact: true });
  for (const [size, create, move, title, issue] of [
    [undefined, "Create the desktop Workstream.", "Move #7 to the Workstream.", "Desktop plans", 7],
    [phone, "Create the phone Workstream.", "Move #8 to the Workstream.", "Phone plans", 8],
  ] as const) {
    if (size) {
      await page.setViewportSize(size);
    }
    await page.goto("/chat");
    await input.fill(create);
    await send.click();
    await page
      .getByRole("main")
      .getByRole("listitem")
      .filter({ hasText: `Create the Workstream "${title}"` })
      .getByRole("button", { name: "Answer" })
      .click();
    await page.getByRole("dialog").getByRole("button", { name: "Approve" }).click();
    // The side bar of a phone is hidden, and it has the link.
    const link = page.locator("nav a", { hasText: title });
    await expect(link).toBeAttached();
    await input.fill(move);
    await send.click();
    await expect(
      page.getByText(`Moved #${issue} to the Workstream #12 Integrate loyalty plans.`),
    ).toBeVisible();
    await expect(page).toHaveURL("/chat");
    await expect(link).toBeAttached();
    // The move requests a Start, and the dispatch gives the issue a task.
    const reset = await page.request.delete(`/e2e/dispatches/owner/shop/${issue}`);
    expect(reset.ok()).toBe(true);
  }
});

test("each chat keeps the text that the Owner did not send", async ({ page }) => {
  const lead = page.getByLabel("Message to the Lead");
  const coordinator = page.getByLabel("Message to the Coordinator");
  const devices = page.locator('nav a[href="/devices"]').filter({ visible: true });

  await page.goto("/chat");
  await coordinator.fill("Plan the garden");
  await devices.click();
  await expect(page).toHaveURL("/devices");
  await page.goBack();
  await expect(coordinator).toHaveValue("Plan the garden");
  await page.reload();
  await expect(coordinator).toHaveValue("Plan the garden");
  await page.route("/api/chat/messages", (route) => route.fulfill({ status: 204 }));
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(coordinator).toHaveValue("");
  await page.reload();
  await expect(coordinator).toHaveValue("");

  await page.goto("/workstreams/plants/garden/19");
  await lead.fill("Water the roses");
  await devices.click();
  await expect(page).toHaveURL("/devices");
  await page.goBack();
  await expect(lead).toHaveValue("Water the roses");
  await page.reload();
  await expect(lead).toHaveValue("Water the roses");

  await page.goto("/workstreams/plants/garden/18");
  await expect(lead).toHaveValue("");
  await lead.fill("Cut the roses");
  await page.goBack();
  await expect(lead).toHaveValue("Water the roses");
});

test("the open chat shows the messages that arrived while the live connection was down", async ({
  page,
  browser,
}) => {
  await page.setViewportSize(phone);
  await page.goto("/workstreams/plants/garden/12");
  await expect(page.getByText("Red roses sell best.")).toBeVisible();
  await page.evaluate("window.sameDocument = true");
  // The page connects again when the browser is online again. The new live connection fails until the route goes
  // away.
  let refused = 0;
  await page.route("/api/events", (route) => {
    refused++;
    return route.abort();
  });
  await page.evaluate("window.dispatchEvent(new Event('online'))");
  await expect.poll(() => refused).toBeGreaterThan(0);

  const other = await browser.newPage();
  await logIn(other);
  await other.goto("/workstreams/plants/garden/12");
  await other.getByLabel("Message to the Lead").fill("Water the roses at night.");
  await other.getByRole("button", { name: "Send", exact: true }).click();
  await expect(other.getByText("Water the roses at night.")).toBeVisible();
  await other.context().close();
  await expect(page.getByText("Water the roses at night.")).toBeHidden();

  await page.unroute("/api/events");
  await page.evaluate("window.dispatchEvent(new Event('online'))");
  await expect(page.getByText("Water the roses at night.")).toBeVisible();
  expect(await page.evaluate("window.sameDocument")).toBe(true);
});

test("Resume takes the issue off the list, and the hint goes away", async ({ page }) => {
  // GitHub sends the browser to this page after the Owner authorizes the App.
  await page.goto("/api/github/user-callback?code=user-code");
  const main = page.getByRole("main");
  for (const [size, workstream, numbers, issues] of [
    [undefined, 20, [21, 22], ["Dig the tulip beds", "Buy tulip bulbs"]],
    [phone, 30, [31, 32], ["Dig the lily beds", "Buy lily bulbs"]],
  ] as const) {
    if (size) {
      await page.setViewportSize(size);
    }
    // A live task waits for a slot, or its agent works, or it waits for the Lead to start an Implementer.
    const live = async (number: number) => {
      const tasks = await get<{ number: number; state: string }[]>(
        page,
        `/api/workstreams/plants/garden/${workstream}/tasks`,
      );
      const state = tasks.find((task) => task.number === number)?.state;
      return state === "queued" || state === "working" || state === "waits for start_implementer";
    };
    const ids = await addStoppedItems(page, workstream, [
      [numbers[0], issues[0]],
      [numbers[1], issues[1]],
    ]);
    await page.goto(`/workstreams/plants/garden/${workstream}`);
    const resume = main.getByRole("button", { name: "Resume", exact: true });
    await expect(resume).toHaveCount(2);
    // The list is above the input and fits the screen.
    expect(
      await page.evaluate(`(() => {
        const field = document.querySelector('main form textarea').getBoundingClientRect()
        const buttons = [...document.querySelectorAll('main button')].filter((button) => button.textContent === 'Resume')
        return buttons.every((button) => {
          const box = button.getBoundingClientRect()
          return box.left >= 0 && box.right <= window.innerWidth && box.bottom <= field.top
        }) && document.documentElement.scrollWidth <= window.innerWidth
      })()`),
    ).toBe(true);
    // The side bar of a phone is hidden, and it has the hint.
    const hint = page
      .locator(`nav a[href="/workstreams/plants/garden/${workstream}"]`)
      .getByText("needs you");
    await expect(hint).toBeAttached();

    const dialog = page.getByRole("dialog");
    const confirm = dialog.getByRole("button", { name: "Resume", exact: true });
    await resume.first().click();
    await confirm.click();
    await expect(main.locator("li:not(aside *)").filter({ hasText: issues[0] })).toBeHidden();
    await expect(main.locator("li:not(aside *)").filter({ hasText: issues[1] })).toBeVisible();
    await expect(hint).toBeAttached();
    await expect.poll(() => live(numbers[0])).toBe(true);
    await resume.click();
    await confirm.click();
    await expect(main.locator("li:not(aside *)").filter({ hasText: issues[1] })).toBeHidden();
    await expect(hint).not.toBeAttached();
    await expect.poll(() => live(numbers[1])).toBe(true);
    await removeItems(page, ids);
  }
});

test("Resume of a row in the chat opens a panel with the rendered text", async ({ page }) => {
  await page.setViewportSize(phone);
  await routeInboxItems(page, stoppedItems);
  await page.goto(shop);
  const main = page.getByRole("main");
  const row = main.getByRole("listitem").filter({ hasText: "Add plan model" });
  await expect(row.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
  const box = async (selector: string) =>
    (await page.locator(selector).last().boundingBox()) ?? { y: 0, height: 0 };
  const message = await box("[data-message]");
  const input = await box("main form textarea");
  expect(message.y + message.height).toBeLessThanOrEqual(input.y);
  expect(message.height).toBeGreaterThan(0);

  await expect(row.getByRole("button", { name: "Answer" })).toHaveCount(0);
  await row.getByRole("button", { name: "Resume", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add plan model" });
  await expect(
    dialog.getByText("Each plan needs a limit of seats and a price in cents."),
  ).toBeVisible();
  await expect(dialog.locator("strong", { hasText: "Question:" })).toBeVisible();
  await expect(dialog).not.toContainText("**");
  await expect(dialog).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

// The names of the buttons and links of the row of an item, and the link to GitHub.
async function actionsOf(page: Page, path: string, title: string) {
  await page.goto(path);
  const row = page.getByRole("main").locator("li:not(aside *)").filter({ hasText: title });
  await expect(row).toBeVisible();
  return {
    buttons: await buttonNames(row),
    links: await row
      .getByRole("link")
      .evaluateAll((links) =>
        links.map((link) => `${link.textContent}:${link.getAttribute("href")}`),
      ),
  };
}

test("a question shows the same row, with the same buttons, in the Inbox and in the chat", async ({
  page,
}) => {
  await routeInboxItems(page, [longTitleItem]);
  const inbox = await actionsOf(page, "/inbox", longTitle);
  const chat = await actionsOf(page, shop, longTitle);

  expect(chat).toEqual(inbox);
  expect(chat.buttons).toEqual(["Answer", "Chat about #409"]);
  expect(chat.links).toEqual([
    "#409:https://github.com/owner/shop/issues/409",
    "Open GitHub:https://github.com/owner/shop/issues/409",
  ]);
});

test("a stopped task shows Resume and Open GitHub in the chat", async ({ page }) => {
  await routeInboxItems(page, stoppedItems);
  const chat = await actionsOf(page, shop, "Let customers change plans");

  expect(chat.buttons).toEqual(["Resume", "Chat about #42"]);
  expect(chat.links).toContain("Open GitHub:https://github.com/owner/shop/issues/42");
});

test("only a Lead failed row in the chat has Dismiss", async ({ page }) => {
  await routeInboxItems(page, [...stoppedItems, longTitleItem, ...otherItems]);
  await page.goto(shop);
  const rows = page.getByRole("main").getByRole("listitem");
  const dismiss = rows.getByRole("button", { name: "Dismiss" });

  await expect(rows.filter({ hasText: "The Lead did not get your message" })).toBeVisible();
  await expect(dismiss).toHaveCount(1);
  await expect(
    rows.filter({ hasText: "The Lead did not get your message" }).getByRole("button", {
      name: "Dismiss",
    }),
  ).toBeVisible();
});

test("a sent answer closes the panel, and the chat stays open", async ({ page }) => {
  await page.goto("/api/github/user-callback?code=shop-code");
  const created = await page.request.post("/e2e/inbox-items");
  const id = Number(await created.text());
  try {
    await page.route(inboxRoute, (route) =>
      route.fulfill({ json: { data: [{ ...longTitleItem, id, issue: 40 }] } }),
    );
    await page.goto(shop);
    const main = page.getByRole("main");
    const panel = page.getByRole("dialog");

    await main.getByRole("button", { name: "Answer" }).click();
    await expect(panel.locator("strong", { hasText: "Question:" })).toBeVisible();
    await panel.getByRole("textbox", { name: "Your answer" }).fill("Ten seats.");
    const response = page.waitForResponse(`**/api/inbox/${id}/answer`);
    await panel.getByRole("button", { name: "Send", exact: true }).click();

    expect((await response).status()).toBe(200);
    await expect(panel).toHaveCount(0);
    await expect(page).toHaveURL(shop);
    await expect(main.getByLabel("Message to the Lead")).toBeVisible();
    await expect(main.getByRole("listitem").filter({ hasText: longTitle })).toHaveCount(0);
  } finally {
    await page.request.delete(`/e2e/inbox-items/${id}`);
  }
});

test("the chat of a Workstream does not show an item of another Workstream", async ({ page }) => {
  const other = {
    ...longTitleItem,
    organization: "plants",
    repository: "plants/garden",
    workstreamRepository: "plants/garden",
    title: "Water the roses",
  };
  await routeInboxItems(page, [
    other,
    {
      ...other,
      id: 208,
      repository: "owner/shop",
      workstreamRepository: "owner/shop",
      workstream: 14,
      title: "Plan the autumn sale",
    },
  ]);

  await page.goto(shop);
  await expect(page.getByRole("main").getByLabel("Message to the Lead")).toBeVisible();
  await expect(page.getByText("Water the roses")).toHaveCount(0);
  await expect(page.getByText("Plan the autumn sale")).toHaveCount(0);

  await page.goto("/workstreams/plants/garden/12");
  await expect(
    page.getByRole("main").getByRole("listitem").filter({ hasText: "Water the roses" }),
  ).toBeVisible();
  await expect(page.getByText("Plan the autumn sale")).toHaveCount(0);
});

test("the chat of a Workstream shows an item of a task in another repository", async ({ page }) => {
  await page.goto("/api/github/user-callback?code=shop-code");
  await routeInboxItems(page, [
    {
      ...longTitleItem,
      id: 209,
      repository: "plants/garden",
      issue: 77,
      title: "Water the roses",
      link: "https://github.com/plants/garden/issues/77",
    },
  ]);

  await page.goto(shop);
  const row = page.getByRole("main").getByRole("listitem").filter({ hasText: "Water the roses" });
  await expect(row).toBeVisible();
  await expect(row.getByRole("link", { name: "#77", exact: true })).toHaveAttribute(
    "href",
    "https://github.com/plants/garden/issues/77",
  );
});

async function boxOf(locator: Locator) {
  const found = await locator.boundingBox();
  expect(found).not.toBeNull();
  return found ?? { x: 0, y: 0, width: 0, height: 0 };
}

test("a row in the chat shares the line with its link on a phone, and shows its title in full on a desktop", async ({
  page,
}) => {
  await routeInboxItems(page, [longTitleItem]);
  const main = page.getByRole("main");
  const row = main.getByRole("listitem").filter({ hasText: longTitle });
  const title = row.getByText(longTitle);
  const reason = row.getByText("The Lead asks a question");
  const reference = row.getByRole("link", { name: "#409", exact: true });
  const answer = row.getByRole("button", { name: "Answer" });
  const noHorizontalScroll = () =>
    page.evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth");

  await page.setViewportSize(phone);
  await page.goto(shop);
  await expect(title).toBeVisible();
  const phoneTitle = await boxOf(title);
  expect(phoneTitle.height).toBeLessThanOrEqual(24);
  const phoneReference = await boxOf(reference);
  expect(phoneReference.y).toBeLessThan(phoneTitle.y + phoneTitle.height);
  expect(phoneReference.y + phoneReference.height).toBeGreaterThan(phoneTitle.y);
  const phoneReason = await boxOf(reason);
  expect(phoneReason.y).toBeGreaterThanOrEqual(phoneTitle.y + phoneTitle.height);
  await expect(answer).toBeVisible();
  const phoneAnswer = await boxOf(answer);
  expect(phoneAnswer.y).toBeGreaterThanOrEqual(phoneReason.y + phoneReason.height);
  expect(phoneAnswer.x + phoneAnswer.width).toBeLessThanOrEqual(phone.width);
  expect(await noHorizontalScroll()).toBe(true);

  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto(shop);
  await expect(title).toBeVisible();
  const desktopTitle = await boxOf(title);
  const desktopReference = await boxOf(reference);
  expect(desktopReference.y).toBeLessThan(desktopTitle.y + desktopTitle.height);
  expect(desktopReference.y + desktopReference.height).toBeGreaterThan(desktopTitle.y);
  await expect(title).toHaveJSProperty("scrollWidth", await title.evaluate((el) => el.clientWidth));
  await expect(answer).toBeVisible();
  const desktopRow = await boxOf(row);
  const desktopAnswer = await boxOf(answer);
  expect(desktopAnswer.x + desktopAnswer.width).toBeLessThanOrEqual(
    desktopRow.x + desktopRow.width,
  );
  expect(await noHorizontalScroll()).toBe(true);
});

test("Start gives an open task a button, also with a blocker, and the row shows ready", async ({
  page,
}) => {
  await page.goto("/api/github/user-callback?code=user-code");
  await page.goto("/workstreams/plants/garden/19");
  await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
  const rows = page.getByRole("listitem");
  const start = page.getByRole("button", { name: /^Start #/ });
  await expect(rows.filter({ hasText: "#70 Order the bark" })).toBeVisible();
  await expect(rows.filter({ hasText: "blocked by #70" })).toBeVisible();
  await expect(rows.filter({ hasText: "needs-human" })).toBeVisible();
  await expect(start).toHaveCount(2);
  await expect(start.first()).toHaveAccessibleName("Start #70");
  await expect(start.last()).toHaveAccessibleName("Start #71 when unblocked");
  await expect(
    rows.filter({ hasText: "#72 Water the bark" }).getByRole("button", { name: /^Start / }),
  ).toHaveCount(0);

  await start.first().click();
  // The next poll dispatches the issue, so the badge can already show a later state.
  await expect(rows.filter({ hasText: "#70 Order the bark" }).getByText(started)).toBeVisible();
  await expect(start).toHaveCount(1);

  await page.reload();
  await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
  await expect(rows.filter({ hasText: "#70 Order the bark" }).getByText(started)).toBeVisible();
  await expect(start).toHaveCount(1);

  await undoDispatch(page, 70);
});

test("Start of a task with a blocker sends the start request, and the row shows ready and the blocker", async ({
  page,
}) => {
  await page.goto("/api/github/user-callback?code=user-code");
  await page.goto("/workstreams/plants/garden/19");
  await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
  const row = page.getByRole("listitem").filter({ hasText: "#71 Spread the bark" });
  const start = row.getByRole("button", { name: "Start #71 when unblocked" });
  await expect(start).toHaveAttribute("title", "Start #71 when unblocked");

  const request = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/repositories/plants/garden/issues/71/start") &&
      response.request().method() === "POST",
  );
  await start.click();
  expect((await request).status()).toBe(200);
  await expect(
    page.getByRole("status").filter({ hasText: "You started #71 Spread the bark." }),
  ).toBeVisible();
  await expect(row.getByText("start waits", { exact: true })).toBeVisible();
  await expect(row.getByText("blocked by #70")).toBeVisible();
  await expect(start).toHaveCount(0);

  await page.reload();
  await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
  await expect(row.getByText("start waits", { exact: true })).toBeVisible();
  await expect(row.getByText("blocked by #70")).toBeVisible();
  await expect(start).toHaveCount(0);

  const reset = await page.request.delete("/e2e/ready/plants/garden/71");
  expect(reset.ok()).toBe(true);
});

test("Resume gives a needs-human task with no blocker a button that waits for the request, and the line leaves needs-human", async ({
  page,
}) => {
  await page.goto("/api/github/user-callback?code=user-code");
  // The route adds #73, a needs-human task with a blocker.
  await page.route("**/api/workstreams/plants/garden/19/tasks", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { data: object[] };
    body.data.push({
      number: 73,
      title: "Rake the bark",
      kind: "task",
      evergreen: false,
      state: "needs-human",
      depth: 0,
      repository: "plants/garden",
      implementer: null,
      otherRepository: false,
      url: "https://github.com/plants/garden/issues/73",
      blockedBy: [{ number: 70, repository: null, workstreamTitle: "" }],
      startWait: "",
      merging: false,
      pausedUntil: null,
      wait: "",
    });
    await route.fulfill({ response, json: body });
  });
  const requests: Route[] = [];
  await page.route("**/api/repositories/plants/garden/issues/*/resume", (route) => {
    requests.push(route);
  });
  await page.goto("/workstreams/plants/garden/19");
  await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
  const rows = page.getByRole("listitem");
  const resume = page.getByRole("button", { name: /^Resume #/ });
  await expect(rows.filter({ hasText: "#73 Rake the bark" })).toBeVisible();
  await expect(
    rows
      .filter({ hasText: "#73 Rake the bark" })
      .getByRole("button", { name: /^(Start|Resume|Stop) / }),
  ).toHaveCount(0);
  await expect(resume).toHaveCount(1);
  await expect(resume).toHaveAccessibleName("Resume #72");
  await expect(resume).toHaveAttribute("title", "Resume #72");

  await resume.click();
  await expect(resume).toBeDisabled();
  await expect(resume.locator('[data-slot="spinner"]')).toBeVisible();
  await expect.poll(() => requests.length).toBe(1);
  expect(requests[0].request().url()).toMatch(/\/issues\/72\/resume$/);

  await requests[0].continue();
  await expect(resume).toHaveCount(0);
  // The next poll dispatches the issue, so the badge can already show a later state.
  await expect(rows.filter({ hasText: "#72 Water the bark" }).getByText(started)).toBeVisible();

  await undoDispatch(page, 72, "mobius:needs-human");
});

test("the Tasks tab shows owner/name#N and the Start button for a task of another repository, and the button starts it there", async ({
  page,
}) => {
  await page.goto("/api/github/user-callback?code=user-code");
  await page.route("**/api/workstreams/plants/garden/19/tasks", async (route) => {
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
  const requests: string[] = [];
  await page.route("**/api/repositories/*/*/issues/*/start", async (route) => {
    requests.push(new URL(route.request().url()).pathname);
    await route.fulfill({ json: { record: "" } });
  });
  await page.goto("/workstreams/plants/garden/19");
  await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
  const row = page.getByRole("listitem").filter({ hasText: "plants/orchard#5 Pick the apples" });
  await expect(row).toBeVisible();
  const start = row.getByRole("button", { name: "Start plants/orchard#5" });
  await expect(start).toBeVisible();

  await start.click();
  await expect.poll(() => requests).toEqual(["/api/repositories/plants/orchard/issues/5/start"]);
});

const stopStates = [
  { state: "open", wait: "" },
  { state: "triage", wait: "" },
  { state: "needs-human", wait: "" },
  { state: "closed", wait: "" },
  { state: "working", wait: "" },
  { state: "ready", wait: "" },
  { state: "review", wait: "" },
  { state: "working", wait: "slot" },
  { state: "question", wait: "" },
  { state: "working", wait: "ci" },
  { state: "working", wait: "lead" },
  { state: "working", wait: "owner" },
  { state: "working", wait: "start_implementer" },
  { state: "start waits", wait: "" },
  { state: "open", wait: "owner_action" },
];

async function routeStopTasks(page: Page) {
  await page.route("**/api/workstreams/plants/garden/19/tasks", (route) =>
    route.fulfill({
      json: {
        data: stopStates.map(({ state, wait }, index) => ({
          number: 80 + index,
          title: `Task ${index}`,
          kind: "task",
          evergreen: false,
          state,
          depth: 0,
          repository: "plants/garden",
          implementer: null,
          otherRepository: false,
          url: `https://github.com/plants/garden/issues/${80 + index}`,
          blockedBy: index === 5 ? [{ number: 70, repository: null, workstreamTitle: "" }] : [],
          startWait: "",
          merging: false,
          pausedUntil: null,
          wait,
        })),
      },
    }),
  );
}

test("the Tasks tab shows Stop for a ready or running task, also with a blocker, and for no other state", async ({
  page,
}) => {
  await page.goto("/api/github/user-callback?code=user-code");
  await routeStopTasks(page);
  await page.goto("/workstreams/plants/garden/19");
  await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
  const rows = page.getByRole("listitem");
  await expect(rows.filter({ hasText: "#80 Task 0" })).toBeVisible();
  await page.getByLabel("Show closed tasks").filter({ visible: true }).click();
  for (const [index, { state, wait }] of stopStates.entries()) {
    const name = `${state} ${wait}`;
    const row = rows.filter({ hasText: `#${80 + index} Task ${index}` });
    await expect(row, name).toBeVisible();
    const stop = row.getByRole("button", { name: `Stop #${80 + index}` });
    if (index >= 4) {
      await expect(stop, name).toHaveCount(1);
      await expect(stop).toHaveAttribute("title", `Stop #${80 + index}`);
    } else {
      await expect(stop, name).toHaveCount(0);
    }
  }
});

test("Stop sends the stop request for its issue, and a 409 answer shows its error below the line", async ({
  page,
}) => {
  await page.goto("/api/github/user-callback?code=user-code");
  await routeStopTasks(page);
  const requests: string[] = [];
  await page.route("**/api/repositories/*/*/issues/*/stop", async (route) => {
    requests.push(new URL(route.request().url()).pathname);
    if (requests.length === 1) {
      await route.fulfill({
        status: 409,
        json: { error: "The Owner must authorize the Mobius App." },
      });
    } else {
      await route.fulfill({ json: { record: "" } });
    }
  });
  await page.goto("/workstreams/plants/garden/19");
  await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
  const row = page.getByRole("listitem").filter({ hasText: "#84 Task 4" });
  const stop = row.getByRole("button", { name: "Stop #84" });

  await stop.click();
  await expect.poll(() => requests).toEqual(["/api/repositories/plants/garden/issues/84/stop"]);
  await expect(row.getByText("The Owner must authorize the Mobius App.")).toBeVisible();

  await stop.click();
  await expect.poll(() => requests.length).toBe(2);
  await expect(row.getByText("The Owner must authorize the Mobius App.")).toBeHidden();
});

test("the Tasks tab shows the closed tasks muted, with only the Chat button, when the switch is on", async ({
  page,
}) => {
  await page.goto("/workstreams/owner/shop/12");
  await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
  const rows = page.getByRole("listitem");
  const closed = rows.filter({ hasText: "#37 Remove the old plan page" });
  await expect(rows.filter({ hasText: "#41 Add plan model" })).toBeVisible();
  await expect(closed).toBeHidden();

  await page.getByLabel("Show closed tasks").filter({ visible: true }).click();
  await expect(closed.getByText("closed", { exact: true })).toBeVisible();
  await expect(closed.getByText("#37 Remove the old plan page")).toHaveClass(
    /text-muted-foreground/,
  );
  await expect(closed.getByRole("button")).toHaveCount(2);
  await expect(closed.getByRole("button", { name: "Chat about #37" })).toBeVisible();
  await expect(closed.getByRole("button", { name: "Start #37" })).toHaveCount(0);
  await expect(rows.filter({ hasText: "#36 Rename the plan table" })).toBeVisible();

  await page.getByLabel("Show closed tasks").filter({ visible: true }).click();
  await expect(closed).toBeHidden();
});

test("the note closes the Workstream when all tasks are closed", async ({ page }) => {
  const main = page.getByRole("main");
  const note = main.getByText("All tasks are closed.");
  const close = main.getByRole("button", { name: "Close Workstream" });
  for (const [size, workstream, task, showsList] of [
    [undefined, 50, 52, true],
    [phone, 55, 57, false],
  ] as const) {
    if (size) {
      await page.setViewportSize(size);
    }
    const agents = () =>
      get<{ role: string; endedAt: string | null; endReason: string }[]>(
        page,
        `/api/workstreams/plants/garden/${workstream}/agents`,
      );
    // The side bar of a phone is hidden, and it has the link.
    const link = page.locator(`nav a[href="/workstreams/plants/garden/${workstream}"]`);
    const done = link.getByText("done", { exact: true });
    await page.goto(`/workstreams/plants/garden/${workstream}`);
    await expect(link).toBeAttached();
    await expect(note).toBeHidden();
    await expect(done).not.toBeAttached();

    // The Lead moves the last open task to another Workstream, and its session still runs.
    await page.getByLabel("Message to the Lead").fill(`Move #${task} to the Workstream #20.`);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page
      .getByRole("main")
      .getByRole("listitem")
      .filter({ hasText: `Move plants/garden#${task} to the Workstream #20 Plant tulips` })
      .getByRole("button", { name: "Answer" })
      .click();
    await page.getByRole("dialog").getByRole("button", { name: "Approve" }).click();
    await expect(note).toBeVisible();
    await expect(done).toBeAttached();
    expect(
      await page.evaluate(`(() => {
        const button = [...document.querySelectorAll('main button')].find((button) => button.textContent === 'Close Workstream')
        const box = button.getBoundingClientRect()
        const note = button.parentElement
        return box.left >= 0 && box.right <= window.innerWidth && note.scrollWidth <= note.clientWidth
      })()`),
    ).toBe(true);
    expect(
      (await agents()).some((agent) => agent.role === "lead_chat" && agent.endedAt === null),
    ).toBe(true);

    await close.click();
    await expect(page).toHaveURL("/workstreams");
    await expect(link).not.toBeAttached();
    if (showsList) {
      await expect(main.getByText("Water the roses")).toBeVisible();
      await expect(main.getByText("Plant daisies")).not.toBeAttached();
      await expect(note).not.toBeAttached();
    }
    // The close stops each agent session of the Workstream, also when GitHub refuses the close.
    await expect
      .poll(async () =>
        (await agents()).every(
          (agent) =>
            agent.endedAt !== null && (agent.role !== "lead_chat" || agent.endReason === "stopped"),
        ),
      )
      .toBe(true);
  }
});

const closureItem = (kind: string, repository: string, number: number, title: string) => ({
  kind,
  repository,
  number,
  title,
  url: `https://github.com/${repository}/issues/${number}`,
});

test("the Close dialog names the repository of an item of another repository", async ({ page }) => {
  const dialog = page.getByRole("dialog");
  await page.route("**/api/workstreams/plants/garden/30/closure", (route) =>
    route.fulfill({
      json: {
        data: [
          closureItem("pullRequest", "owner/orchard", 8, "Pick the pears"),
          closureItem("issue", "owner/orchard", 7, "Water the pears"),
          closureItem("issue", "plants/garden", 30, "Plant lilies"),
        ],
      },
    }),
  );
  await page.goto("/workstreams/plants/garden/30");
  await page.getByRole("tab", { name: "Details" }).filter({ visible: true }).click();
  await page
    .getByRole("tabpanel", { name: "Details" })
    .getByRole("button", { name: "Close" })
    .click();

  await expect(dialog.getByText("owner/orchard#8 Pick the pears")).toBeVisible();
  await expect(dialog.getByText("owner/orchard#7 Water the pears")).toBeVisible();
  await expect(dialog.getByText("#30 Plant lilies", { exact: true })).toBeVisible();
});

test("the Details tab closes the Workstream with its open issues", async ({ page }) => {
  const main = page.getByRole("main");
  const dialog = page.getByRole("dialog");
  const closeButton = page
    .getByRole("tabpanel", { name: "Details" })
    .getByRole("button", { name: "Close" });
  await page.goto("/workstreams/plants/garden/30");
  await page.getByRole("tab", { name: "Details" }).filter({ visible: true }).click();
  await expect(page.getByText("Sep 28, 2026")).toBeVisible();
  await expect(page.getByText("Completed tasks")).toBeVisible();
  await closeButton.click();
  await expect(dialog.getByText("#31 Dig the lily beds")).toBeVisible();
  await expect(dialog.getByText("#32 Buy lily bulbs")).toBeVisible();
  await expect(dialog.getByText("#30 Plant lilies")).toBeVisible();

  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  expect(await detailsStatus(page)).toBe(200);

  await closeButton.click();
  await dialog.getByRole("button", { name: "Close as won't do" }).click();
  await expect(page).toHaveURL("/workstreams");
  await expect(main.getByRole("heading", { name: "Workstreams" })).toBeVisible();
  await expect(main.getByText("Plant lilies")).not.toBeAttached();
  await expect.poll(() => detailsStatus(page)).toBe(409);
});

test("the Evergreen switch of the Details tab moves the Workstream in the side bar", async ({
  page,
}) => {
  const details = page.getByRole("tabpanel", { name: "Details" });
  const evergreen = details.getByRole("switch", { name: "Evergreen" });
  const sidebar = page.getByRole("navigation").first();
  const workstreams = sidebar.getByRole("link", { name: "Workstreams" });
  const link = sidebar.getByRole("link", { name: /^Integrate loyalty plans/ });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/workstreams/owner/shop/12");
  await page.getByRole("tab", { name: "Details" }).click();
  await expect(evergreen).not.toBeChecked();
  await expect(link).toBeVisible();
  expect((await workstreams.boundingBox())!.y).toBeLessThan((await link.boundingBox())!.y);

  await evergreen.click();
  await expect(evergreen).toBeChecked();
  await expect
    .poll(async () => (await workstreams.boundingBox())!.y > (await link.boundingBox())!.y)
    .toBe(true);

  await evergreen.click();
  await expect(evergreen).not.toBeChecked();
  await expect
    .poll(async () => (await workstreams.boundingBox())!.y < (await link.boundingBox())!.y)
    .toBe(true);
});

const autopilotTexts = [
  "You start the tasks and merge them.",
  "Mobius starts the ready tasks. You merge.",
  "You start the tasks. Mobius merges after the Lead approves.",
  "Mobius starts the ready tasks and merges after the Lead approves.",
];

test("the Autopilot menu of the chat head sets the level and the Workstream list shows its icon", async ({
  page,
}) => {
  const menu = page.getByRole("menu");
  const sidebar = page.getByRole("navigation").first();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(shop);
  await expect(sidebar.getByRole("link", { name: /^Integrate loyalty plans/ })).toBeVisible();
  await expect(sidebar.getByRole("img", { name: /^Autopilot: / })).toHaveCount(1);

  await page.getByRole("button", { name: "Autopilot: Off" }).click();
  await expect(menu.getByRole("menuitemradio")).toHaveCount(4);
  for (const text of autopilotTexts) {
    await expect(menu.getByText(text, { exact: true })).toBeVisible();
  }
  await menu.getByRole("menuitemradio", { name: /^Merge only/ }).click();
  await expect(menu).toBeHidden();
  await expect(page.getByRole("button", { name: "Autopilot: Merge only" })).toBeVisible();
  await expect(
    sidebar
      .getByRole("link", { name: /^Integrate loyalty plans/ })
      .getByRole("img", { name: "Autopilot: Merge only" }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Autopilot: Merge only" }).click();
  await menu.getByRole("menuitemradio", { name: /^Off/ }).click();
  await expect(page.getByRole("button", { name: "Autopilot: Off" })).toBeVisible();
  await expect(sidebar.getByRole("img", { name: /^Autopilot: / })).toHaveCount(1);
});

const autopilotItemIcons = [
  { name: /^Off/, level: "off" },
  { name: /^Start tasks/, level: "start" },
  { name: /^Merge only/, level: "merge" },
  { name: /^Start and merge/, level: "start_and_merge" },
];

test("each item of the Autopilot menu shows the icon of its level", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(shop);

  await page.getByRole("button", { name: "Autopilot: Off" }).click();
  for (const { name, level } of autopilotItemIcons) {
    await expect(
      page.getByRole("menuitemradio", { name }).locator(`svg[data-level="${level}"]`),
    ).toHaveCount(1);
  }
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toBeHidden();
});

test("each item of the Autopilot sheet shows the icon of its level", async ({ page }) => {
  await page.setViewportSize(phone);
  await page.goto(shop);

  await page.getByRole("button", { name: "Autopilot: Off" }).click();
  const sheet = page.getByRole("dialog", { name: "Autopilot" });
  for (const { name, level } of autopilotItemIcons) {
    await expect(
      sheet.getByRole("radio", { name }).locator(`svg[data-level="${level}"]`),
    ).toHaveCount(1);
  }
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
});

test("the Autopilot trigger shows a level that the server gives after the selection", async ({
  page,
}) => {
  const level = (name: string) => page.getByRole("button", { name: `Autopilot: ${name}` });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(shop);

  await level("Off").click();
  await page.getByRole("menuitemradio", { name: /^Merge only/ }).click();
  await expect(level("Merge only")).toBeVisible();
  await expect(
    page.getByRole("navigation").first().getByRole("img", { name: "Autopilot: Merge only" }),
  ).toBeVisible();

  const status = await page.evaluate(async () => {
    const response = await fetch("/api/workstreams/owner/shop/12/autopilot", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ level: "off" }),
    });
    return response.status;
  });
  expect(status).toBe(200);
  await expect(level("Off")).toBeVisible();
});

// The tests that create the Workstreams owner/shop#46 and #47 come before. Each change of a level adds records to the
// chat of its Workstream, and the later tests read the chat of owner/shop#12, so the first Workstream here is #47.
for (const [device, size] of [
  ["desktop", { width: 1280, height: 800 }],
  ["phone", phone],
] as const) {
  test(`the Autopilot switch of a Workstream shows its own level after a choice in another Workstream on a ${device}`, async ({
    page,
  }) => {
    const first = "/workstreams/owner/shop/47";
    const item = (name: RegExp) =>
      device === "desktop"
        ? page.getByRole("menuitemradio", { name })
        : page.getByRole("radio", { name });
    await page.setViewportSize(size);
    await page.goto(first);
    await expect(page.getByRole("button", { name: "Autopilot: Off" })).toBeEnabled();
    const held: Route[] = [];
    const release = async () => {
      await Promise.all(held.splice(0).map((route) => route.continue()));
      await page.unroute("**/api/workstreams");
    };
    try {
      // The Workstream list gives the new level after the Owner has opened the second Workstream.
      await page.route("**/api/workstreams", (route) => {
        held.push(route);
      });
      await page.getByRole("button", { name: "Autopilot: Off" }).click();
      await item(/^Merge only/).click();
      await expect.poll(() => held.length).toBeGreaterThan(0);
      await expect(page.getByRole("button", { name: "Autopilot: Merge only" })).toBeVisible();

      if (device === "phone") {
        await page
          .getByRole("link", { name: "Workstreams", exact: true })
          .filter({ visible: true })
          .click();
      }
      await page.locator(`a[href="${shop}"]`).filter({ visible: true }).click();
      await expect(page).toHaveURL(shop);
      await expect(page.getByRole("button", { name: "Autopilot: Off" })).toBeVisible();
      const listed = page.waitForResponse((response) =>
        response.url().endsWith("/api/workstreams"),
      );
      await release();
      await listed;
      if (device === "desktop") {
        await expect(
          page.locator(`a[href="${first}"]`).getByRole("img", { name: "Autopilot: Merge only" }),
        ).toBeVisible();
      }
      await page.getByRole("button", { name: "Autopilot: Off" }).click();
      await expect(item(/^Off/)).toBeChecked();
      await expect(item(/^Merge only/)).not.toBeChecked();
    } finally {
      await release();
      const status = await page.evaluate(async () => {
        const response = await fetch("/api/workstreams/owner/shop/47/autopilot", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ level: "off" }),
        });
        return response.status;
      });
      expect(status).toBe(200);
    }
  });
}

test("the Autopilot sheet of the phone top bar sets the level", async ({ page }) => {
  const sheet = page.getByRole("dialog", { name: "Autopilot" });
  await page.setViewportSize(phone);
  await page.goto(shop);

  await page.getByRole("button", { name: "Autopilot: Off" }).click();
  await expect(sheet.getByRole("radio")).toHaveCount(4);
  for (const text of autopilotTexts) {
    await expect(sheet.getByText(text, { exact: true })).toBeVisible();
  }
  await sheet.getByRole("radio", { name: /^Start and merge/ }).click();
  await expect(sheet).toBeHidden();
  await expect(page.getByRole("button", { name: "Autopilot: Start and merge" })).toBeVisible();

  await page.getByRole("button", { name: "Autopilot: Start and merge" }).click();
  await sheet.getByRole("radio", { name: /^Off/ }).click();
  await expect(page.getByRole("button", { name: "Autopilot: Off" })).toBeVisible();
});

const gapBetween = async (left: Locator, right: Locator) => {
  const leftBox = await left.boundingBox();
  const rightBox = await right.boundingBox();
  return (rightBox?.x ?? 0) - ((leftBox?.x ?? 0) + (leftBox?.width ?? 0));
};

test("the Autopilot trigger of the phone top bar shows only the icon, next to Brief and Tasks", async ({
  page,
}) => {
  await page.setViewportSize(phone);
  await page.goto(shop);

  const trigger = page.getByRole("button", { name: "Autopilot: Off" });
  const brief = page.getByRole("banner").getByRole("button", { name: "Brief", exact: true });
  const tasks = page.getByRole("button", { name: "Tasks", exact: true });
  await expect(trigger).toBeVisible();
  await expect(trigger).toHaveAttribute("title", "Autopilot: Off");
  await expect(trigger).not.toContainText("Off");
  for (const gap of [await gapBetween(trigger, brief), await gapBetween(brief, tasks)]) {
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(16);
  }
});

test("the Autopilot trigger of the desktop chat head sits on the right edge with the level name", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(shop);

  const trigger = page.getByRole("button", { name: "Autopilot: Off" });
  const header = page.getByRole("main").locator("section > header").first();
  await expect(trigger).toBeVisible();
  await expect(trigger).toContainText("Off");
  const triggerBox = await trigger.boundingBox();
  const headerBox = await header.boundingBox();
  const edge = (headerBox?.x ?? 0) + (headerBox?.width ?? 0);
  expect(edge - ((triggerBox?.x ?? 0) + (triggerBox?.width ?? 0))).toBeLessThan(24);
});

test("a refused Autopilot level shows the error and keeps the old level", async ({ page }) => {
  await page.route("**/api/workstreams/owner/shop/12/autopilot", (route) =>
    route.fulfill({ status: 409, json: { error: "The Workstream cannot merge." } }),
  );
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(shop);

  await page.getByRole("button", { name: "Autopilot: Off" }).click();
  await page.getByRole("menuitemradio", { name: /^Start tasks/ }).click();
  await expect(page.getByText("The Workstream cannot merge.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Autopilot: Off" })).toBeEnabled();
});

test("the Evergreen switch of a Workstream that Mobius manages is on and disabled", async ({
  page,
}) => {
  const details = page.getByRole("tabpanel", { name: "Details" });
  await page.goto("/workstreams");
  await waitForEvergreen(page);
  await page.goto("/workstreams/owner/shop/14");
  await page.getByRole("tab", { name: "Details" }).filter({ visible: true }).click();

  await expect(details.getByRole("switch", { name: "Evergreen" })).toBeChecked();
  await expect(details.getByRole("switch", { name: "Evergreen" })).toBeDisabled();
  await expect(
    details.getByText("Mobius manages this Workstream, so this value cannot change."),
  ).toBeVisible();
});

test("an evergreen Workstream with all tasks closed shows no done badge and no Close Workstream button", async ({
  page,
}) => {
  const main = page.getByRole("main");
  await page.route("**/api/workstreams", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      data: { repository: string; number: number; allTasksClosed: boolean; evergreen: boolean }[];
    };
    for (const workstream of body.data) {
      if (workstream.repository === "owner/shop" && workstream.number === 12) {
        workstream.allTasksClosed = true;
      }
      if (workstream.repository === "owner/shop" && workstream.number === 13) {
        workstream.allTasksClosed = false;
      }
      if (workstream.repository === "owner/shop" && workstream.number === 14) {
        workstream.allTasksClosed = true;
        workstream.evergreen = true;
      }
    }
    await route.fulfill({ response, json: body });
  });

  await page.goto("/workstreams");
  await expect(main.getByText("done")).toHaveCount(1);
  await expect(
    main.getByRole("link").filter({ hasText: "Integrate loyalty plans" }).getByText("done"),
  ).toBeVisible();

  await page.goto("/workstreams/owner/shop/14");
  await expect(main.getByLabel("Message to the Lead")).toBeVisible();
  await expect(main.getByText("All tasks are closed.")).toHaveCount(0);
  await expect(main.getByRole("button", { name: "Close Workstream" })).toHaveCount(0);

  await page.goto(shop);
  await expect(main.getByRole("button", { name: "Close Workstream" })).toBeVisible();
});

test("a reportedFinished Workstream shows the done badge and the Close Workstream bar, and an unreported or evergreen one does not", async ({
  page,
}) => {
  const main = page.getByRole("main");
  let reported = false;
  await page.route("**/api/workstreams", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      data: {
        repository: string;
        number: number;
        allTasksClosed: boolean;
        reportedFinished: boolean;
        evergreen: boolean;
      }[];
    };
    for (const workstream of body.data) {
      if (workstream.repository === "owner/shop" && workstream.number === 12) {
        workstream.allTasksClosed = false;
        workstream.reportedFinished = reported;
      }
      if (workstream.repository === "owner/shop" && workstream.number === 13) {
        workstream.allTasksClosed = false;
        workstream.reportedFinished = false;
      }
      if (workstream.repository === "owner/shop" && workstream.number === 14) {
        workstream.allTasksClosed = false;
        workstream.reportedFinished = reported;
        workstream.evergreen = true;
      }
    }
    await route.fulfill({ response, json: body });
  });

  await page.goto("/workstreams");
  await expect(main.getByText("Integrate loyalty plans")).toBeVisible();
  await expect(main.getByText("done")).toHaveCount(0);

  await page.goto(shop);
  await expect(main.getByLabel("Message to the Lead")).toBeVisible();
  await expect(main.getByText("The Lead reported the Workstream as finished.")).toHaveCount(0);
  await expect(main.getByRole("button", { name: "Close Workstream" })).toHaveCount(0);

  reported = true;
  await page.goto("/workstreams");
  await expect(main.getByText("done")).toHaveCount(1);
  await expect(
    main.getByRole("link").filter({ hasText: "Integrate loyalty plans" }).getByText("done"),
  ).toBeVisible();

  await page.goto("/workstreams/owner/shop/14");
  await expect(main.getByLabel("Message to the Lead")).toBeVisible();
  await expect(main.getByText("The Lead reported the Workstream as finished.")).toHaveCount(0);
  await expect(main.getByRole("button", { name: "Close Workstream" })).toHaveCount(0);

  await page.goto(shop);
  await expect(main.getByText("The Lead reported the Workstream as finished.")).toBeVisible();
  await expect(main.getByText("All tasks are closed.")).toHaveCount(0);
  await expect(main.getByRole("button", { name: "Close Workstream" })).toBeVisible();
  await expect(page.locator(`nav a[href="${shop}"]`).getByText("done")).toBeVisible();
});

test("a Workstream with all tasks closed and one open todo hides Close Workstream and done until the Owner completes the todo", async ({
  page,
}) => {
  const seasonal = "/workstreams/owner/shop/13";
  const todoQuery = new URLSearchParams({
    kind: "todo",
    repository: "owner/shop",
    workstream: "13",
    issue: "43",
    pullRequest: "44",
    title: "MOBIUS_SMTP_HOST",
    reason: "mandatory \u00b7 Seasonal prices",
    text: "env_var: MOBIUS_SMTP_HOST",
  });
  const createdTodo = await page.request.post(`/e2e/inbox-items?${todoQuery}`);
  expect(createdTodo.ok()).toBe(true);
  const todoId = Number(await createdTodo.text());

  try {
    const main = page.getByRole("main");
    await page.goto("/workstreams");
    await expect(main.getByText("Seasonal prices")).toBeVisible();
    await expect(
      main
        .getByRole("link")
        .filter({ hasText: "Seasonal prices" })
        .getByText("done", { exact: true }),
    ).toHaveCount(0);

    await page.goto(seasonal);
    await expect(main.getByText("All tasks are closed. 1 open todo.")).toBeVisible();
    await expect(main.getByRole("button", { name: "Close Workstream" })).toHaveCount(0);
    await expect(
      page.locator(`nav a[href="${seasonal}"]`).getByText("done", { exact: true }),
    ).toHaveCount(0);

    const todoRow = main
      .getByRole("list", { name: "Pending actions" })
      .getByRole("listitem")
      .filter({ hasText: "Deployment todos" });
    await expect(todoRow).toBeVisible();
    await todoRow.getByRole("button", { name: "Complete todos (1)" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "MOBIUS_SMTP_HOST" }).click();
    await dialog.getByRole("textbox", { name: "Note" }).fill("Set MOBIUS_SMTP_HOST.");
    const done = page.waitForResponse(`**/api/inbox/${todoId}/done`);
    await dialog.getByRole("button", { name: "Send", exact: true }).click();
    expect((await done).status()).toBe(200);
    await expect(dialog).toHaveCount(0);

    await expect(main.getByText("All tasks are closed.", { exact: true })).toBeVisible();
    await expect(main.getByRole("button", { name: "Close Workstream" })).toBeVisible();
    await expect(
      page.locator(`nav a[href="${seasonal}"]`).getByText("done", { exact: true }),
    ).toBeVisible();
  } finally {
    await page.request.delete(`/e2e/inbox-items/${todoId}`);
  }
});

test("a reportedFinished Workstream with open todos shows the count and hides Close Workstream and done", async ({
  page,
}) => {
  const main = page.getByRole("main");
  await page.route("**/api/workstreams", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      data: {
        repository: string;
        number: number;
        allTasksClosed: boolean;
        reportedFinished: boolean;
        openTodos: number;
      }[];
    };
    for (const workstream of body.data) {
      if (workstream.repository === "owner/shop" && workstream.number === 12) {
        workstream.allTasksClosed = false;
        workstream.reportedFinished = true;
        workstream.openTodos = 2;
      }
    }
    await route.fulfill({ response, json: body });
  });

  await page.goto("/workstreams");
  await expect(main.getByText("Integrate loyalty plans")).toBeVisible();
  await expect(
    main
      .getByRole("link")
      .filter({ hasText: "Integrate loyalty plans" })
      .getByText("done", { exact: true }),
  ).toHaveCount(0);

  await page.goto(shop);
  await expect(main.getByText("All tasks are closed. 2 open todos.")).toBeVisible();
  await expect(main.getByRole("button", { name: "Close Workstream" })).toHaveCount(0);
  await expect(
    page.locator(`nav a[href="${shop}"]`).getByText("done", { exact: true }),
  ).toHaveCount(0);
});

test("the close of a Workstream does not leave the page that the user opened", async ({ page }) => {
  const second = "/workstreams/owner/shop/14";
  await page.route("**/api/workstreams", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      data: { repository: string; number: number; allTasksClosed: boolean }[];
    };
    for (const workstream of body.data) {
      if (workstream.repository === "owner/shop" && workstream.number === 12) {
        workstream.allTasksClosed = true;
      }
    }
    await route.fulfill({ response, json: body });
  });
  let held: Route | undefined;
  await page.route("**/api/workstreams/*/*/*/complete", (route) => {
    held = route;
  });
  await page.goto(shop);
  await page.getByRole("main").getByRole("button", { name: "Close Workstream" }).click();
  await expect.poll(() => held).toBeDefined();

  await page.locator(`nav a[href="${second}"]`).filter({ visible: true }).click();
  await expect(page).toHaveURL(second);
  const answered = page.waitForResponse("**/api/workstreams/owner/shop/12/complete");
  await held?.fulfill({ json: { record: "" } });
  await answered;
  await expect(page).toHaveURL(second);
  await expect(page.getByRole("main").getByLabel("Message to the Lead")).toBeVisible();
});

test("the close of a Workstream in the Details tab does not leave the page that the user opened", async ({
  page,
}) => {
  const second = "/workstreams/owner/shop/14";
  let held: Route | undefined;
  await page.route("**/api/workstreams/*/*/*/close", (route) => {
    held = route;
  });
  await page.goto(shop);
  await page.getByRole("tab", { name: "Details" }).filter({ visible: true }).click();
  await page
    .getByRole("tabpanel", { name: "Details" })
    .getByRole("button", { name: "Close" })
    .click();
  await page.getByRole("dialog").getByRole("button", { name: "Close as won't do" }).click();
  await expect.poll(() => held).toBeDefined();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();

  await page.locator(`nav a[href="${second}"]`).filter({ visible: true }).click();
  await expect(page).toHaveURL(second);
  const answered = page.waitForResponse("**/api/workstreams/owner/shop/12/close");
  await held?.fulfill({ json: { record: "" } });
  await answered;
  await expect(page).toHaveURL(second);
});

const writingNow = (page: Page) =>
  page.route("**/api/chat?*", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { data: { writing: boolean; stoppable: boolean } };
    body.data.writing = true;
    body.data.stoppable = true;
    await route.fulfill({ response, json: body });
  });

test("the send button follows the text and the writing agent", async ({ page }) => {
  await page.addInitScript(fakeMicrophone);
  await writingNow(page);
  await page.goto(shop);
  const main = page.getByRole("main");
  const input = main.getByLabel("Message to the Lead");
  const send = main.getByRole("button", { name: "Send", exact: true });
  const stop = main.getByRole("button", { name: "Stop the reply", exact: true });

  await expect(stop).toBeEnabled();
  await expect(stop).toHaveAttribute("title", "Stop the reply");
  await expect(send).toHaveCount(0);
  await input.fill("   ");
  await expect(stop).toBeEnabled();
  await input.fill("Add a plan");
  await expect(send).toBeEnabled();
  await expect(send).toHaveAttribute("title", "Send");
  await expect(stop).toHaveCount(0);

  await input.fill("");
  const stopped = page.waitForRequest((request) => request.url().endsWith("/api/chat/stop"));
  await stop.click();
  await stopped;
});

test("the stop button takes no tap in the first 500 ms after it shows", async ({ page }) => {
  await writingNow(page);
  let stops = 0;
  await page.route("**/api/chat/stop", (route) => {
    stops++;
    return route.fulfill({ status: 204 });
  });
  const held: Route[] = [];
  await page.route("**/api/chat/messages", (route) => {
    held.push(route);
  });
  await page.route("**/api/events", (route) =>
    route.fulfill({ contentType: "text/event-stream", body: "" }),
  );
  await page.goto(shop);
  const main = page.getByRole("main");
  const input = main.getByLabel("Message to the Lead");
  const stop = main.getByRole("button", { name: "Stop the reply", exact: true });
  await expect(stop).toBeEnabled();

  await input.fill("Add a plan");
  await main.getByRole("button", { name: "Send", exact: true }).click();
  await expect(stop).toBeVisible();
  await stop.click({ force: true });
  await expect(stop).toBeEnabled();
  expect(stops).toBe(0);

  await stop.click();
  await expect.poll(() => stops).toBe(1);
  await Promise.all(held.map((route) => route.abort()));
});

test("the status line tells that a message of the Owner waits for the agent", async ({ page }) => {
  await page.route("**/api/chat?*", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      data: { writing: boolean; messages: { author: string; deliveredAt: string | null }[] };
    };
    body.data.writing = true;
    for (const message of body.data.messages) {
      if (message.author === "Owner") {
        message.deliveredAt = null;
      }
    }
    await route.fulfill({ response, json: body });
  });
  await page.goto(shop);
  const main = page.getByRole("main");
  await expect(main.getByText("The message waits for the Lead.")).toBeVisible();
  await expect(main.getByText("The Lead writes a reply.")).toHaveCount(0);
});

test("the status line tells that the agent writes when the agent got each message", async ({
  page,
}) => {
  await page.route("**/api/chat?*", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      data: { writing: boolean; messages: { author: string; deliveredAt: string | null }[] };
    };
    body.data.writing = true;
    for (const message of body.data.messages) {
      if (message.author === "Owner") {
        message.deliveredAt = "2026-10-15T08:40:00Z";
      }
    }
    await route.fulfill({ response, json: body });
  });
  await page.goto(shop);
  const main = page.getByRole("main");
  await expect(main.getByText("The Lead writes a reply.")).toBeVisible();
  await expect(main.getByText("The message waits for the Lead.")).toHaveCount(0);
});

test("the status line tells that the agent writes when the Owner sent each message again", async ({
  page,
}) => {
  await page.route("**/api/chat?*", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      data: {
        writing: boolean;
        messages: { author: string; deliveredAt: string | null; cancelledAt: string | null }[];
      };
    };
    body.data.writing = true;
    for (const message of body.data.messages) {
      if (message.author === "Owner") {
        message.deliveredAt = null;
        message.cancelledAt = "2026-10-15T08:45:00Z";
      }
    }
    await route.fulfill({ response, json: body });
  });
  await page.goto(shop);
  const main = page.getByRole("main");
  await expect(main.getByText("The Lead writes a reply.")).toBeVisible();
  await expect(main.getByText("The message waits for the Lead.")).toHaveCount(0);
});

test("the status line tells that the agent writes when only a display-only message has no delivery time", async ({
  page,
}) => {
  await page.route("**/api/chat?*", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      data: {
        writing: boolean;
        messages: { author: string; deliveredAt: string | null; displayOnly: boolean }[];
      };
    };
    body.data.writing = true;
    for (const message of body.data.messages) {
      if (message.author === "Owner") {
        message.deliveredAt = null;
        message.displayOnly = true;
      }
    }
    await route.fulfill({ response, json: body });
  });
  await page.goto(shop);
  const main = page.getByRole("main");
  await expect(main.getByText("The Lead writes a reply.")).toBeVisible();
  await expect(main.getByText("The message waits for the Lead.")).toHaveCount(0);
});

test("the stop button shows only while a stop has an effect", async ({ page }) => {
  await page.route("**/api/chat?*", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { data: { writing: boolean; stoppable: boolean } };
    body.data.writing = true;
    body.data.stoppable = false;
    await route.fulfill({ response, json: body });
  });
  await page.goto(shop);
  const main = page.getByRole("main");
  await expect(main.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await expect(main.getByRole("button", { name: "Stop the reply" })).toHaveCount(0);
});

test("the send button is disabled with no text while the agent does not write", async ({
  page,
}) => {
  await page.goto(shop);
  const main = page.getByRole("main");
  const input = main.getByLabel("Message to the Lead");
  const send = main.getByRole("button", { name: "Send", exact: true });
  await expect(send).toBeDisabled();
  await expect(main.getByRole("button", { name: "Stop the reply" })).toHaveCount(0);
  await input.fill("  ");
  await expect(send).toBeDisabled();
  await input.fill("Add a plan");
  await expect(send).toBeEnabled();
});

test("the box holds the text area, the attach button, the voice button and the send button", async ({
  page,
}) => {
  await page.addInitScript(fakeMicrophone);
  await page.goto(shop);
  const main = page.getByRole("main");
  const input = main.getByLabel("Message to the Lead");
  const box = input.locator("..");
  const attach = main.getByRole("button", { name: "Attach images", exact: true });
  const mic = main.getByRole("button", { name: "Start voice input", exact: true });
  const send = main.getByRole("button", { name: "Send", exact: true });
  await expect(input).toHaveCSS("border-top-width", "0px");
  await expect(box).toHaveCSS("border-top-width", "1px");
  const frame = (await box.boundingBox())!;
  const field = (await input.boundingBox())!;
  const attachBox = (await attach.boundingBox())!;
  const micBox = (await mic.boundingBox())!;
  const sendBox = (await send.boundingBox())!;
  for (const button of [attachBox, micBox, sendBox]) {
    expect(button.x).toBeGreaterThanOrEqual(frame.x);
    expect(button.x + button.width).toBeLessThanOrEqual(frame.x + frame.width);
    expect(button.y).toBeGreaterThanOrEqual(frame.y);
    expect(button.y + button.height).toBeLessThanOrEqual(frame.y + frame.height);
    expect(button.y).toBeGreaterThanOrEqual(field.y + field.height);
  }
  expect(field.width).toBeGreaterThan(frame.width - 24);
  expect(attachBox.x).toBeLessThan(micBox.x);
  expect(micBox.x + micBox.width).toBeLessThanOrEqual(sendBox.x);
  expect(attachBox.x).toBeLessThan(frame.x + 16);
  expect(sendBox.x + sendBox.width).toBeGreaterThan(frame.x + frame.width - 16);
  for (const button of [attach, mic, send]) {
    await expect(button).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
  }
  await expect(send).toHaveCSS("border-top-left-radius", /e\+07px$/);

  await expect(input).toBeFocused();
  await input.blur();
  const border = (await page.evaluate(
    "getComputedStyle(document.querySelector('main form textarea').parentElement).borderTopColor",
  )) as string;
  await input.focus();
  await expect(box).not.toHaveCSS("border-top-color", border);
  await expect(box).toHaveCSS("box-shadow", "none");
});

for (const [device, size] of [
  ["desktop", undefined],
  ["phone", phone],
] as const) {
  test(`a long text grows the box and stays above the buttons on a ${device}`, async ({ page }) => {
    await page.addInitScript(fakeMicrophone);
    if (size) {
      await page.setViewportSize(size);
    }
    await page.goto(shop);
    const main = page.getByRole("main");
    const input = main.getByLabel("Message to the Lead");
    const attach = main.getByRole("button", { name: "Attach images", exact: true });
    const mic = main.getByRole("button", { name: "Start voice input", exact: true });
    const send = main.getByRole("button", { name: "Send", exact: true });
    const short = (await input.boundingBox())!.height;
    await input.fill("A long line without a break. ".repeat(80));
    const long = (await input.boundingBox())!;
    expect(long.height).toBeGreaterThan(short);
    expect(long.height).toBeLessThanOrEqual(160);
    expect(await input.evaluate((field) => field.scrollHeight > field.clientHeight)).toBe(true);
    for (const button of [attach, mic, send]) {
      const buttonBox = (await button.boundingBox())!;
      expect(buttonBox.y).toBeGreaterThanOrEqual(long.y + long.height);
      if (size) {
        expect(buttonBox.width).toBeGreaterThanOrEqual(44);
        expect(buttonBox.height).toBeGreaterThanOrEqual(44);
      }
    }
  });
}

test.describe("on a phone", () => {
  test.use({ viewport: phone });

  test("the textarea stays wide with the voice button and the Stop button", async ({ page }) => {
    await page.addInitScript(fakeMicrophone);
    await page.route("**/api/chat?*", async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { data: { writing: boolean; stoppable: boolean } };
      body.data.writing = true;
      body.data.stoppable = true;
      await route.fulfill({ response, json: body });
    });
    await page.goto(shop);
    const main = page.getByRole("main");
    await expect(main.getByRole("button", { name: "Stop the reply", exact: true })).toBeVisible();
    await expect(main.getByRole("button", { name: "Start voice input" })).toBeVisible();
    const width = await page.evaluate("document.querySelector('textarea').clientWidth");
    expect(width).toBeGreaterThanOrEqual(120);
    expect(
      await page.evaluate(
        "document.querySelector('form').scrollWidth <= document.querySelector('form').clientWidth",
      ),
    ).toBe(true);
  });
});

test("the chat shows one separator before the first message of each day", async ({ page }) => {
  const times = [
    "2025-12-30T20:00:00Z",
    "2026-09-28T09:30:00Z",
    "2026-09-28T21:40:00Z",
    "2026-10-14T09:12:00Z",
    "2026-10-15T08:37:00Z",
    "2026-10-15T08:38:00Z",
  ];
  await page.clock.setFixedTime("2026-10-15T12:00:00Z");
  await page.route("**/api/chat?*", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { data: { messages: unknown[] } };
    body.data.messages = times.map((time, index) => ({
      id: index + 1,
      author: "Lead",
      text: `Message ${index + 1}`,
      time,
      action: null,
      browserId: "",
      cancelledAt: null,
      deliveredAt: null,
      failedAt: null,
      question: null,
      stoppedAt: null,
      voice: false,
      voiceSeconds: 0,
      images: 0,
      inboxItems: [],
      links: [],
      selections: [],
      displayOnly: false,
      organization: "owner",
      repository: "owner/shop",
      workstream: 12,
    }));
    await route.fulfill({ response, json: body });
  });
  await page.goto(shop);
  const main = page.getByRole("main");
  await expect(main.getByText("Message 6")).toBeVisible();

  const order = await main
    .locator("[role=separator], [data-message]")
    .evaluateAll((elements) =>
      elements.map((element) =>
        element.getAttribute("role") === "separator"
          ? (element.getAttribute("aria-label") ?? "")
          : (element.textContent ?? "").match(/Message \d/)?.[0],
      ),
    );
  expect(order).toEqual([
    "Tue, Dec 30, 2025",
    "Message 1",
    "Mon, Sep 28",
    "Message 2",
    "Message 3",
    "Yesterday",
    "Message 4",
    "Today",
    "Message 5",
    "Message 6",
  ]);
  await expect(main.getByRole("separator", { name: "Mon, Sep 28" })).toHaveText("Mon, Sep 28");
});

test.describe("a time zone east of UTC", () => {
  test.use({ timezoneId: "Europe/Warsaw" });

  test("the chat shows the UTC times of a Mobius text in the local time", async ({ page }) => {
    await page.route("**/api/chat?*", async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { data: { messages: unknown[] } };
      body.data.messages = [
        {
          id: 1,
          author: "Event",
          text: "2026-09-28 09:30 UTC stop of #42\n\nSince 2026-09-28 23:45 UTC the check fails. Keep 09:30 UTC.",
          time: "2026-09-28T09:30:00Z",
          action: null,
          browserId: "",
          cancelledAt: null,
          deliveredAt: null,
          failedAt: null,
          question: null,
          stoppedAt: null,
          voice: false,
          voiceSeconds: 0,
          images: 0,
          inboxItems: [],
          links: [],
          selections: [],
          displayOnly: false,
          organization: "owner",
          repository: "owner/shop",
          workstream: 12,
        },
      ];
      await route.fulfill({ response, json: body });
    });
    await page.goto(shop);
    const main = page.getByRole("main");
    await expect(main.getByText("Sep 28, 11:30 AM stop of #42")).toBeVisible();
    await main.getByText("Sep 28, 11:30 AM stop of #42").click();
    await expect(
      main.getByText("Since Sep 29, 01:45 AM the check fails. Keep 09:30 UTC."),
    ).toBeVisible();
  });
});

async function longHistory(page: Page) {
  await page.route("**/api/chat?*", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { data: { messages: unknown[] } };
    body.data.messages = Array.from({ length: 60 }, (_, index) => ({
      id: 1 + index,
      author: index % 2 === 0 ? "Owner" : "Lead",
      text: `History ${index} ${"word ".repeat(30)}`,
      time: "2026-10-15T08:37:00Z",
      action: null,
      browserId: "",
      cancelledAt: null,
      deliveredAt: null,
      failedAt: null,
      question: null,
      stoppedAt: null,
      voice: false,
      voiceSeconds: 0,
      images: 0,
      inboxItems: [],
      links: [],
      selections: [],
      displayOnly: false,
      organization: "owner",
      repository: "owner/shop",
      workstream: 12,
    }));
    await route.fulfill({ response, json: body });
  });
}

// The page and the content area must not scroll, and only the message list does.
const pageScroll = `(() => ({
  window: window.scrollY,
  document: document.scrollingElement.scrollHeight - document.scrollingElement.clientHeight,
  content: document.getElementById('content').scrollTop,
  contentOverflow: document.getElementById('content').scrollHeight - document.getElementById('content').clientHeight,
}))()`;

for (const [device, size] of [
  ["desktop", undefined],
  ["phone", phone],
] as const) {
  test(`the message list scrolls and the page does not on a ${device}`, async ({ page }) => {
    if (size) {
      await page.setViewportSize(size);
    }
    await longHistory(page);
    await page.goto(shop);
    const list = page.locator("[data-message]").first().locator("..");
    await expect(page.getByText("History 59 ")).toBeVisible();
    await expect.poll(() => page.evaluate(shows("History 59 ", "end"))).toBe(true);

    const end = await list.evaluate((element) => element.scrollTop);
    expect(end).toBeGreaterThan(0);
    await list.hover();
    // A wheel scroll is animated, and a long one can stop before the end of the list.
    const scrollBy = (delta: number) =>
      expect.poll(async () => {
        await page.mouse.wheel(0, delta);
        return list.evaluate((element) => element.scrollTop);
      });
    await scrollBy(-100000).toBe(0);
    await scrollBy(100000).toBeGreaterThanOrEqual(end);
    await expect(list).toHaveCSS("overscroll-behavior-y", "contain");
    expect(await page.evaluate(pageScroll)).toEqual({
      window: 0,
      document: 0,
      content: 0,
      contentOverflow: 0,
    });
  });
}

test.describe("on a phone with the keyboard", () => {
  test.use({ viewport: phone, isMobile: true, hasTouch: true });

  test("the input stays on the tab bar after a send and after the focus leaves", async ({
    page,
  }) => {
    await longHistory(page);
    await page.goto(shop);
    await expect.poll(() => page.evaluate(shows("History 59 ", "end"))).toBe(true);
    const form = page.getByRole("main").locator("form");
    const tabBar = page.locator("nav").last();
    const gap = async () =>
      (await tabBar.boundingBox())!.y -
      (await form.boundingBox())!.y -
      (await form.boundingBox())!.height;
    expect(await gap()).toBeCloseTo(0, 0);

    const input = page.getByLabel("Message to the Lead");
    await input.tap();
    await page.keyboard.type("keyboard");
    await page.getByRole("button", { name: "Send", exact: true }).tap();
    await expect.poll(() => sent(page)).toContain("keyboard");
    await expect.poll(() => page.evaluate(shows("keyboard", "end"))).toBe(true);
    expect(await gap()).toBeCloseTo(0, 0);

    await input.blur();
    await page.getByRole("main").locator("[data-message]").first().tap();
    expect(await gap()).toBeCloseTo(0, 0);
    expect(await page.evaluate(pageScroll)).toEqual({
      window: 0,
      document: 0,
      content: 0,
      contentOverflow: 0,
    });
  });
});

async function expectStates(page: Page) {
  const main = page.getByRole("main");
  const message = (text: string) => main.locator("[data-message]", { hasText: text });
  const stored = message("Stored note").getByRole("img", {
    name: "Stored, waits for the agent",
  });
  await expect(stored).toBeVisible();
  await expect(stored).toHaveAttribute("title", "Stored, waits for the agent");
  const delivered = message("Delivered note").getByRole("img", {
    name: "Delivered to the agent at 08:40 AM",
  });
  await expect(delivered).toBeVisible();
  await expect(delivered).toHaveAttribute("title", "Delivered to the agent at 08:40 AM");
  const stopped = message("Stopped note").getByRole("img", {
    name: "Stopped, the agent did not get it, at 08:41 AM",
  });
  await expect(stopped).toBeVisible();
  await expect(stopped).toHaveAttribute("title", "Stopped, the agent did not get it, at 08:41 AM");
  const failed = message("Failed note").getByRole("img", {
    name: "Not delivered, the agent failed, at 08:42 AM",
  });
  await expect(failed).toBeVisible();
  await expect(failed).toHaveAttribute("title", "Not delivered, the agent failed, at 08:42 AM");
  await expect(failed).toHaveClass(/text-destructive/);
  await expect(
    message("Failed after a delivery note").getByRole("img", {
      name: "Delivered to the agent at 08:44 AM",
    }),
  ).toBeVisible();
  const cancelled = message("Cancelled note").getByRole("img", {
    name: "Cancelled, sent again below, at 08:45 AM",
  });
  await expect(cancelled).toBeVisible();
  await expect(cancelled).toHaveAttribute("title", "Cancelled, sent again below, at 08:45 AM");
  const fromInbox = message("Inbox answer note").getByRole("img", {
    name: "Sent from the Inbox at 08:37 AM",
  });
  await expect(fromInbox).toBeVisible();
  await expect(fromInbox).toHaveAttribute("title", "Sent from the Inbox at 08:37 AM");
  await expect(message("Lead note").getByRole("img")).toHaveCount(0);
  await expect(main.getByText("Waits for the agent")).toHaveCount(0);
}

async function fulfillLoad(route: Route, deliveredAt: string | null, marker?: string) {
  const response = await route.fetch();
  const body = (await response.json()) as {
    data: { messages: { id: number; text: string; deliveredAt: string | null }[] };
  };
  if (marker) {
    body.data.messages.push({
      ...body.data.messages[0],
      id: 9999,
      text: marker,
      deliveredAt: null,
    });
  }
  for (const other of body.data.messages) {
    if (other.text === "Delivered by a load") {
      other.deliveredAt = deliveredAt;
    }
  }
  await route.fulfill({ response, json: body });
}

test.describe("the state of an Owner message", () => {
  const states: {
    text: string;
    deliveredAt: string | null;
    stoppedAt: string | null;
    failedAt: string | null;
    cancelledAt: string | null;
    displayOnly?: boolean;
  }[] = [
    {
      text: "Stored note",
      deliveredAt: null,
      stoppedAt: null,
      failedAt: null,
      cancelledAt: null,
    },
    {
      text: "Delivered note",
      deliveredAt: "2026-10-15T08:40:00Z",
      stoppedAt: null,
      failedAt: null,
      cancelledAt: null,
    },
    {
      text: "Stopped note",
      deliveredAt: null,
      stoppedAt: "2026-10-15T08:41:00Z",
      failedAt: null,
      cancelledAt: null,
    },
    {
      text: "Failed note",
      deliveredAt: null,
      stoppedAt: null,
      failedAt: "2026-10-15T08:42:00Z",
      cancelledAt: null,
    },
    {
      text: "Failed after a delivery note",
      deliveredAt: "2026-10-15T08:44:00Z",
      stoppedAt: null,
      failedAt: "2026-10-15T08:43:00Z",
      cancelledAt: null,
    },
    {
      text: "Cancelled note",
      deliveredAt: null,
      stoppedAt: null,
      failedAt: null,
      cancelledAt: "2026-10-15T08:45:00Z",
    },
    {
      text: "Inbox answer note",
      deliveredAt: null,
      stoppedAt: null,
      failedAt: null,
      cancelledAt: null,
      displayOnly: true,
    },
  ];

  async function showStates(
    page: Page,
    organization: string,
    repository: string,
    workstream: number,
  ) {
    await page.route("**/api/chat?*", async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { data: { messages: unknown[] } };
      body.data.messages = [
        ...states.map((state, index) => ({
          id: index + 1,
          author: "Owner",
          browserId: "",
          text: state.text,
          time: "2026-10-15T08:37:00Z",
          deliveredAt: state.deliveredAt,
          stoppedAt: state.stoppedAt,
          voice: false,
          voiceSeconds: 0,
          failedAt: state.failedAt,
          cancelledAt: state.cancelledAt,
          images: 0,
          inboxItems: [],
          links: [],
          selections: [],
          displayOnly: state.displayOnly ?? false,
          organization,
          repository,
          workstream,
          action: null,
          question: null,
        })),
        {
          id: 100,
          author: "Lead",
          browserId: "",
          text: "Lead note",
          time: "2026-10-15T08:37:00Z",
          deliveredAt: null,
          stoppedAt: null,
          voice: false,
          voiceSeconds: 0,
          failedAt: null,
          cancelledAt: null,
          images: 0,
          inboxItems: [],
          links: [],
          selections: [],
          displayOnly: false,
          organization,
          repository,
          workstream,
          action: null,
          question: null,
        },
      ];
      await route.fulfill({ response, json: body });
    });
  }

  test("the Lead chat shows an icon for each state", async ({ page }) => {
    await showStates(page, "owner", "owner/shop", 12);
    await page.goto(shop);
    await expectStates(page);
  });

  test("the Coordinator chat shows an icon for each state", async ({ page }) => {
    await showStates(page, "owner", "", 0);
    await page.goto("/chat");
    await expectStates(page);
  });

  test("an older load does not take the delivery time from a message", async ({ page }) => {
    await page.addInitScript(`
      window.sources = [];
      const add = EventSource.prototype.addEventListener;
      EventSource.prototype.addEventListener = function (type, listener, options) {
        if (this.url.endsWith('/api/events') && !window.sources.includes(this)) {
          window.sources.push(this);
        }
        return add.call(this, type, listener, options);
      };
    `);
    let deliveredAt: string | null = null;
    let marker: string | undefined;
    await page.route("**/api/chat?*", (route) => fulfillLoad(route, deliveredAt, marker));
    await page.goto(shop);
    const main = page.getByRole("main");
    const input = page.getByLabel("Message to the Lead");
    const message = main.locator("[data-message]", { hasText: "Delivered by a load" });
    const deliveredIcon = message.getByRole("img", { name: /^Delivered to the agent at / });
    // A reconnect of the event stream makes the chat read the list again.
    const reload = () =>
      page.evaluate("window.sources.forEach((source) => source.dispatchEvent(new Event('open')))");

    await expect(input).toBeEditable();
    await input.fill("Delivered by a load");
    await input.press("Enter");
    await expect(message).toBeVisible();
    deliveredAt = "2026-10-15T08:40:00Z";
    await reload();
    await expect(deliveredIcon).toBeVisible();

    deliveredAt = null;
    marker = "Older load read";
    await reload();
    await expect(main.getByText("Older load read")).toBeVisible();
    expect(await deliveredIcon.count()).toBe(1);
    await expect(message.getByRole("img", { name: "Stored, waits for the agent" })).toHaveCount(0);
  });

  test("a live message that fails after a delivery shows Not delivered", async ({ page }) => {
    await page.addInitScript(`
      window.sources = [];
      const add = EventSource.prototype.addEventListener;
      EventSource.prototype.addEventListener = function (type, listener, options) {
        if (this.url.endsWith('/api/events') && !window.sources.includes(this)) {
          window.sources.push(this);
        }
        return add.call(this, type, listener, options);
      };
    `);
    const id = 9999;
    const text = "Delivered then failed by a live event";
    const deliveredAt = "2026-10-15T08:40:00Z";
    await page.route("**/api/chat?*", (route) =>
      route.fulfill({
        json: {
          data: {
            harness: "claude-code",
            messages: [
              {
                id,
                author: "Owner",
                browserId: "",
                text,
                time: "2026-10-15T08:39:00Z",
                deliveredAt,
                stoppedAt: null,
                voice: false,
                voiceSeconds: 0,
                failedAt: null,
                cancelledAt: null,
                images: 0,
                inboxItems: [],
                links: [],
                selections: [],
                displayOnly: false,
                organization: "owner",
                repository: "owner/shop",
                workstream: 12,
                action: null,
                question: null,
              },
            ],
            older: false,
            pausedUntil: null,
            stoppable: false,
            writing: false,
          },
        },
      }),
    );
    await page.goto(shop);
    const main = page.getByRole("main");
    const message = main.locator("[data-message]", { hasText: text });
    const delivered = message.getByRole("img", {
      name: `Delivered to the agent at 08:40 AM`,
    });
    await expect(delivered).toBeVisible();

    const failed = {
      id,
      author: "Owner",
      browserId: "",
      text,
      time: "2026-10-15T08:39:00Z",
      deliveredAt: null,
      stoppedAt: null,
      voice: false,
      voiceSeconds: 0,
      failedAt: "2026-10-15T08:45:00Z",
      cancelledAt: null,
      images: 0,
      inboxItems: [],
      links: [],
      selections: [],
      displayOnly: false,
      organization: "owner",
      repository: "owner/shop",
      workstream: 12,
      action: null,
      question: null,
    };
    await page.evaluate(
      `window.sources.forEach((source) => source.dispatchEvent(new MessageEvent('message', { data: ${JSON.stringify(JSON.stringify(failed))} })))`,
    );
    await expect(
      message.getByRole("img", { name: "Not delivered, the agent failed, at 08:45 AM" }),
    ).toBeVisible();
  });
});

test.describe("on a desktop", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("the chat input has the focus when a chat opens", async ({ page }) => {
    for (const path of ["/chat", shop]) {
      await page.goto(path);
      const input = page.getByLabel(/^Message to the /);
      await expect(input).toBeEditable();
      await expect(input).toBeFocused();
    }
  });

  test("the chat input gets the focus again when the Owner goes to another chat", async ({
    page,
  }) => {
    await page.goto(shop);
    const input = page.getByLabel("Message to the Lead");
    await expect(input).toBeFocused();
    await page.getByRole("main").click({ position: { x: 1, y: 1 } });
    await expect(input).not.toBeFocused();
    await page.locator('nav a[href="/workstreams/owner/shop/14"]').click();
    await expect(input).toBeFocused();
  });

  test("the side panel shows the tabs Tasks, Agents, Details and Recurring, and opens Tasks", async ({
    page,
  }) => {
    await page.goto(shop);
    const panel = page.getByRole("complementary");
    await expect(panel.getByRole("tab")).toHaveText(["Tasks", "Agents", "Details", "Recurring"]);
    const tasks = panel.getByRole("tab", { name: "Tasks" });
    await expect(tasks).toHaveAttribute("aria-selected", "true");
    await expect(panel.getByRole("tabpanel", { name: "Tasks" })).toBeVisible();
  });

  test("the Brief button of the chat head opens the Brief in a dialog that Escape, the overlay and the close button close", async ({
    page,
  }) => {
    await page.goto(shop);
    const panel = page.getByRole("complementary");
    const button = page.getByRole("button", { name: "Brief" });
    const dialog = page.getByRole("dialog", { name: "Brief" });
    await expect(button).toBeVisible();
    await expect(button).toHaveText("Brief");
    await expect(dialog).toHaveCount(0);

    await button.click();
    await expect(dialog.getByText("Reward repeat customers.")).toBeVisible();
    await expect(panel.getByRole("tab", { name: "Brief" })).toHaveCount(0);
    await expect(panel.getByRole("tab", { name: "Tasks" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);

    await button.click();
    await expect(dialog).toBeVisible();
    await page.mouse.click(5, 5);
    await expect(dialog).toHaveCount(0);

    await button.click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(dialog).toHaveCount(0);
  });

  test("a narrow chat head shows only the Brief icon, with the name Brief", async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 800 });
    await page.goto(shop);
    const button = page.getByRole("button", { name: "Brief" });
    await expect(button).toBeVisible();
    await expect(button).toHaveAttribute("title", "Brief");
    await expect(button.getByText("Brief")).toHaveCount(1);
    await expect(button.getByText("Brief")).toBeHidden();
    const head = page.getByRole("main").locator("section > header").first();
    const centers = await head.locator(":scope > *").evaluateAll((elements) =>
      elements.map((element) => {
        const box = element.getBoundingClientRect();
        return box.top + box.height / 2;
      }),
    );
    expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(4);
  });

  test("the header of the chat does not show the role and the harness", async ({ page }) => {
    for (const path of ["/chat", shop]) {
      await page.goto(path);
      const header = page.getByRole("main").locator("section > header").first();
      await expect(header).toBeVisible();
      await expect(header).not.toContainText("claude-code");
      await expect(header).not.toContainText("Lead:");
      await expect(header).not.toContainText("Coordinator:");
    }
  });
});

test("the chat of a Workstream shows a Lead question and a Lead action in one list under Waits for you", async ({
  page,
}) => {
  await page.route(inboxRoute, (route) =>
    route.fulfill({ json: { data: [longTitleItem, leadActionItem] } }),
  );
  await page.goto(shop);
  const main = page.getByRole("main");
  const list = main.getByRole("list", { name: "Pending actions" });

  await expect(main.getByRole("heading", { name: "Waits for you (2)" })).toBeVisible();
  const question = list.getByRole("listitem").filter({ hasText: longTitle });
  const action = list.getByRole("listitem").filter({ hasText: leadActionItem.title });
  await expect(list.getByRole("listitem")).toHaveCount(2);
  await expect.poll(() => buttonNames(question)).toEqual(["Answer", "Chat about #409"]);
  await expect.poll(() => buttonNames(action)).toEqual(["Answer", "Chat"]);
});

test("the Coordinator chat shows a Lead failed item in its tray, and a Lead chat does not", async ({
  page,
}) => {
  await page.route(inboxRoute, (route) =>
    route.fulfill({ json: { data: [coordinatorFailedItem] } }),
  );
  await page.goto("/chat");
  const main = page.getByRole("main");
  const row = main
    .getByRole("list", { name: "Pending actions" })
    .getByRole("listitem")
    .filter({ hasText: coordinatorFailedItem.title });

  await expect(main.getByRole("heading", { name: "Waits for you (1)" })).toBeVisible();
  await expect(row).toBeVisible();
  await expect(row.getByText(coordinatorFailedItem.reason)).toBeVisible();
  await expect.poll(() => buttonNames(row)).toEqual(["Send again", "Chat", "Details", "Dismiss"]);
  await row.getByRole("button", { name: "Details" }).click();
  await expect(page.getByRole("dialog").getByText(coordinatorFailedItem.text)).toBeVisible();

  await page.goto(shop);
  await expect(page.getByRole("main").getByRole("heading", { name: /^Waits for you/ })).toHaveCount(
    0,
  );
});

test("a row with no link shows no Open GitHub, on the Inbox page and in the chat", async ({
  page,
}) => {
  const noLink = { ...longTitleItem, link: "", title: "Which plan limits do you want?" };
  await routeInboxItems(page, [noLink]);

  for (const path of ["/inbox", shop]) {
    await page.goto(path);
    const row = page.getByRole("main").locator("li:not(aside *)").filter({ hasText: noLink.title });
    await expect(row.getByRole("button", { name: "Answer" })).toBeVisible();
    await expect(row.getByRole("link", { name: "Open GitHub" })).toHaveCount(0);
  }
});

test("a Lead action with an error shows the error in its row in the chat", async ({ page }) => {
  await routeInboxItems(page, [
    {
      ...leadActionItem,
      action: { ...leadActionItem.action, error: "GitHub refused the edit of the Brief" },
    },
  ]);
  await page.goto(shop);

  await expect(
    page
      .getByRole("main")
      .getByRole("listitem")
      .filter({ hasText: leadActionItem.title })
      .getByRole("alert"),
  ).toHaveText("GitHub refused the edit of the Brief");
});

for (const viewport of [
  { name: "desktop", width: 1280, height: 800 },
  { name: "phone", width: 390, height: 844 },
]) {
  test(`a long word in a task title does not widen the Tasks tab in the ${viewport.name} viewport`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await routeLongTask(page);
    await page.goto(shop);
    if (viewport.name === "phone") {
      await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
    }
    const panel = page.getByRole("tabpanel", { name: "Tasks" }).filter({ visible: true });
    const row = panel.getByRole("listitem").filter({ hasText: longTaskTitle });
    await expect(row).toBeVisible();

    const widths = await panel.evaluate((el) => {
      const boxes = [];
      for (let box: Element | null = el; box; box = box.parentElement) {
        boxes.push({ scrollWidth: box.scrollWidth, clientWidth: box.clientWidth });
      }
      return boxes;
    });
    for (const box of widths) {
      expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth);
    }
    const panelBox = await panel.boundingBox();
    const rowBox = await row.boundingBox();
    expect(rowBox!.x + rowBox!.width).toBeLessThanOrEqual(panelBox!.x + panelBox!.width);
  });
}

test.describe("the records of the actions of the Owner", () => {
  const recordTime = /^(.*) · \d{2}:\d{2} [AP]M$/;

  async function expectRecord(page: Page, path: string, owner: string, records: string[]) {
    await page.goto(path);
    const main = page.getByRole("main");
    const typed = main.locator("[data-message]", { hasText: owner });
    await expect(typed).toBeVisible();
    const typedBox = await typed.boundingBox();
    const typedSize = await typed
      .getByText(owner)
      .evaluate((element) => parseFloat(getComputedStyle(element).fontSize));
    for (const text of records) {
      const record = main.locator("[data-message]", { hasText: text });
      await expect(record).toHaveText(recordTime);
      expect((await record.textContent())!.match(recordTime)![1]).toBe(text);
      await expect(record.getByRole("img")).toHaveCount(0);
      const box = await record.boundingBox();
      expect(box!.x + box!.width).toBeCloseTo(typedBox!.x + typedBox!.width, 0);
      const size = await record.evaluate((element) =>
        parseFloat(getComputedStyle(element).fontSize),
      );
      expect(size).toBeLessThan(typedSize);
    }
  }

  test("the Lead chat shows each record on the right side with its time", async ({ page }) => {
    await expectRecord(page, "/workstreams/plants/garden/12", "Which roses sell best?", [
      "You started #1127.",
      "You set the Autopilot level to Start tasks.",
    ]);
  });

  test("the Coordinator chat shows a record on the right side with its time", async ({ page }) => {
    // The navigation tests count the unread reply of this chat, so the page must not mark it as seen.
    await page.route("/api/chat/seen", (route) => route.fulfill({ status: 204 }));
    await page.addInitScript("localStorage.setItem('organization', 'plants')");
    await expectRecord(page, "/chat", "Start a Workstream for gift cards.", [
      'You dismissed "Which unit?".',
    ]);
  });

  test("the Coordinator chat shows the tell_owner message of a changelog turn as a Coordinator message and no changelog", async ({
    page,
  }) => {
    // The navigation tests count the unread reply of this chat, so the page must not mark it as seen.
    await page.route("/api/chat/seen", (route) => route.fulfill({ status: 204 }));
    await page.addInitScript("localStorage.setItem('organization', 'plants')");
    expect((await page.request.post("/e2e/changelog-turn")).ok()).toBe(true);
    try {
      await page.goto("/chat");
      const main = page.getByRole("main");
      const message = main.locator("[data-message]", {
        hasText: "Release v0.1.4 makes the usage flag of the tests unnecessary.",
      });
      await expect(message).toBeVisible();
      await expect(message.getByText("Coordinator", { exact: true })).toBeVisible();
      await expect(main.getByText("Start a Workstream for gift cards.")).toBeVisible();
      await expect(main.getByText("Changelog")).toHaveCount(0);
      await expect(main.getByText("Lead", { exact: true })).toHaveCount(0);
    } finally {
      expect((await page.request.delete("/e2e/changelog-turn")).ok()).toBe(true);
    }
  });

  test("a live Record message shows the line and is not an unread message", async ({ page }) => {
    await page.addInitScript(`
      window.appSources = [];
      const add = EventSource.prototype.addEventListener;
      EventSource.prototype.addEventListener = function (type, listener, options) {
        if (this.url.endsWith('/api/events') && !window.appSources.includes(this)) {
          window.appSources.push(this);
        }
        return add.call(this, type, listener, options);
      };
    `);
    await page.route("/api/unread", (route) =>
      route.fulfill({
        json: {
          data: [{ organization: "plants", repository: "plants/garden", workstream: 12, count: 1 }],
        },
      }),
    );
    let seen = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/api/chat/seen")) {
        seen++;
      }
    });
    await page.goto("/workstreams/plants/garden/12");
    const main = page.getByRole("main");
    await expect(main.getByText("Red roses sell best.").first()).toBeVisible();
    await expect.poll(() => seen).toBeGreaterThan(0);
    const before = seen;

    const record = {
      id: 999999,
      author: "Record",
      browserId: "",
      text: "You merged PR #1080.",
      time: "2026-10-15T08:37:00Z",
      deliveredAt: null,
      stoppedAt: null,
      voice: false,
      voiceSeconds: 0,
      failedAt: null,
      cancelledAt: null,
      images: 0,
      inboxItems: [],
      links: [],
      selections: [],
      displayOnly: false,
      action: null,
      question: null,
      organization: "plants",
      repository: "plants/garden",
      workstream: 12,
    };
    await page.evaluate(
      `window.appSources.forEach((source) => source.dispatchEvent(new MessageEvent('message', { data: ${JSON.stringify(JSON.stringify(record))} })))`,
    );
    await expect(main.locator("[data-message]", { hasText: record.text })).toHaveText(recordTime);
    expect(seen).toBe(before);
  });
});

const voiceCard = (scope: Locator) => scope.getByRole("group", { name: "Voice recording" });

test("a message that the server stores with the voice mark shows the voice card in its bubble", async ({
  page,
}) => {
  await page.goto(shop);
  await expect(page.locator("[data-message]").first()).toBeVisible();
  const send = (text: string, voice: boolean, seconds: number) =>
    page.evaluate(`(() => {
      const form = new FormData()
      form.append('organization', 'owner')
      form.append('repository', 'owner/shop')
      form.append('workstream', '12')
      form.append('id', crypto.randomUUID())
      form.append('text', ${JSON.stringify(text)})
      form.append('voice', '${voice}')
      form.append('voiceSeconds', '${seconds}')
      return fetch('/api/chat/messages', { method: 'POST', body: form })
    })()`);
  await send("Spoken words for the voice card", true, 75);
  await send("Spoken words of an older message", true, 0);
  await send("Typed words for the voice card", false, 0);
  const spoken = page.locator("[data-message]", { hasText: "Spoken words for the voice card" });
  const older = page.locator("[data-message]", { hasText: "Spoken words of an older message" });
  const typed = page.locator("[data-message]", { hasText: "Typed words for the voice card" });
  await expect(voiceCard(spoken)).toBeVisible();
  await expect(voiceCard(spoken)).toContainText("Voice 1:15");
  await expect(voiceCard(spoken)).toContainText("Spoken words for the voice card");
  await expect(voiceCard(older)).toBeVisible();
  await expect(voiceCard(older)).not.toContainText(/Voice \d/);
  await expect(typed).toBeVisible();
  await expect(voiceCard(typed)).toHaveCount(0);

  await page.reload();
  await expect(voiceCard(spoken)).toContainText("Voice 1:15");
  await expect(voiceCard(older)).toBeVisible();
  await expect(voiceCard(typed)).toHaveCount(0);
});

test("a queued message with the voice mark shows the voice card before the server stores it", async ({
  page,
}) => {
  await page.goto(shop);
  await expect(page.locator("[data-message]").first()).toBeVisible();
  const held: Route[] = [];
  await page.route("**/api/chat/messages", (route) => {
    held.push(route);
  });
  await page.route("**/api/events", (route) =>
    route.fulfill({ contentType: "text/event-stream", body: "" }),
  );
  const id = "voice-queued";
  await page.evaluate(`new Promise((resolve, reject) => {
    const open = indexedDB.open("mobius");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const add = open.result.transaction("outbox", "readwrite").objectStore("outbox").add({
        id: '${id}',
        organization: 'owner',
        repository: 'owner/shop',
        workstream: 12,
        text: 'Queued spoken words',
        images: [],
        inboxItems: [],
        voice: true,
        time: new Date().toISOString(),
        chat: ['owner', 'owner/shop', 12],
      });
      add.onsuccess = () => resolve(undefined);
      add.onerror = () => reject(add.error);
    };
  })`);
  try {
    await page.reload();
    await expect(queued(page)).toHaveCount(1);
    await expect(queued(page).getByRole("paragraph")).toHaveText("Queued spoken words");
    await expect(voiceCard(queued(page))).toBeVisible();
    await expect(voiceCard(queued(page))).toContainText("Queued spoken words");
    await expect(voiceCard(queued(page))).not.toContainText(/Voice \d/);
  } finally {
    await Promise.all(held.map((route) => route.abort()));
    await page.evaluate(`new Promise((resolve, reject) => {
      const open = indexedDB.open("mobius");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const remove = open.result.transaction("outbox", "readwrite").objectStore("outbox").delete('${id}');
        remove.onsuccess = () => resolve(undefined);
        remove.onerror = () => reject(remove.error);
      };
    })`);
  }
});

// The tests have no DOM types, so the checks of the draft store are scripts.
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

test.describe("the Chat button of a task row", () => {
  const issue = "https://github.com/plants/garden/issues/70";

  test.afterEach(async ({ page }) => {
    await page.evaluate(clearDrafts);
    await expect.poll(() => page.evaluate(storedDrafts)).toBe(0);
  });

  test("attaches the task once, and the sent message carries the task", async ({ page }) => {
    const tasks = await get<{ number: number; state: string }[]>(
      page,
      "/api/workstreams/plants/garden/19/tasks",
    );
    const state = tasks.find((task) => task.number === 70)?.state ?? "";
    expect(state).not.toBe("");
    const text = "Please look at this task.";
    let posted: { reference: string; title: string; reason: string; link: string }[] | undefined;
    await page.route("**/api/chat?*", async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as {
        data: { messages: { id: number; time: string }[] };
      };
      if (posted) {
        body.data.messages.push({
          id: 1_000_000,
          action: null,
          author: "Owner",
          browserId: "",
          cancelledAt: null,
          deliveredAt: null,
          failedAt: null,
          images: 0,
          inboxItems: posted,
          links: [],
          selections: [],
          displayOnly: false,
          organization: "plants",
          question: null,
          repository: "plants/garden",
          stoppedAt: null,
          voice: false,
          voiceSeconds: 0,
          text,
          time: "2026-10-15T12:00:00Z",
          workstream: 19,
        } as (typeof body.data.messages)[number]);
      }
      await route.fulfill({ response, json: body });
    });
    await page.route("**/api/chat/messages", (route) => {
      const parts = route.request().postData() ?? "";
      posted = [...parts.matchAll(/name="inboxItems"\r\n\r\n(.*?)\r\n--/g)].map(
        (part) => JSON.parse(part[1]) as NonNullable<typeof posted>[number],
      );
      return route.fulfill({ status: 204 });
    });

    await page.goto("/workstreams/plants/garden/19");
    await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
    const main = page.getByRole("main");
    const composer = main.locator("form");
    const chat = page.getByRole("button", { name: "Chat about #70" });
    await expect(chat).toHaveAttribute("title", "Chat about #70");
    await expect(page.getByRole("button", { name: /^Chat about #/ })).toHaveCount(4);
    await chat.click();
    const card = composer.getByRole("button", { name: "Remove #70" });
    await expect(card).toHaveCount(1);
    await expect(composer.getByText("Order the bark")).toBeVisible();
    await expect(composer.getByText(state, { exact: true })).toBeVisible();
    await chat.click();
    await expect(composer.getByText("Order the bark")).toHaveCount(1);
    await expect(page.getByRole("tab", { name: "Tasks" }).filter({ visible: true })).toBeVisible();

    const input = page.getByLabel("Message to the Lead");
    await expect(input).toBeEditable();
    await input.fill(text);
    await main.getByRole("button", { name: "Send", exact: true }).click();

    await expect
      .poll(() => posted)
      .toEqual([{ reference: "#70", title: "Order the bark", reason: state, link: issue }]);
    const bubble = main.locator("[data-message]", { hasText: text });
    await expect(bubble).toHaveCount(1);
    await expect(main.locator("[data-queued]")).toHaveCount(0);
    const taskCard = bubble.getByRole("button", { name: /Order the bark/ });
    await expect(taskCard).toContainText("#70");
    await expect(taskCard).toContainText(state);
  });

  test("closes the Tasks sheet of a phone and shows the card in the composer", async ({ page }) => {
    await page.setViewportSize(phone);
    await page.goto("/workstreams/plants/garden/19");
    await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
    const sheet = page.getByRole("dialog", { name: "Tasks" });
    await sheet.getByRole("button", { name: "Chat about #70" }).click();
    await expect(sheet).toBeHidden();
    const composer = page.getByRole("main").locator("form");
    await expect(composer.getByRole("button", { name: "Remove #70" })).toBeVisible();
    await expect(composer.getByText("Order the bark")).toBeVisible();
  });
});

const openTaskDetail = async (page: Page, device: "desktop" | "phone") => {
  await page.route("**/api/workstreams/plants/garden/19/tasks/plants/garden/71", (route) =>
    route.fulfill({
      json: {
        data: {
          body: "### Instructions\n- Wear protective gloves.",
          pullRequest: null,
          pullRequestUrl: null,
        },
      },
    }),
  );
  if (device === "phone") {
    await page.setViewportSize(phone);
  }
  await page.goto("/workstreams/plants/garden/19");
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
  await expect(page.locator("#side-task-input")).toBeEditable();
};

const waitForMessageSent = (page: Page) =>
  page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && response.url().endsWith("/api/chat/messages"),
  );

// The server keeps the message of the Owner, so the text of each test is unique.
const storedItems = async (page: Page, text: string) =>
  (
    await get<{ messages: { text: string; inboxItems: unknown[] }[] }>(
      page,
      "/api/chat?organization=plants&repository=plants/garden&workstream=19",
    )
  ).messages.find((message) => message.text === text)?.inboxItems;

test.describe("the detail view of a task", () => {
  test.afterEach(async ({ page }) => {
    await page.evaluate(clearDrafts);
    await expect.poll(() => page.evaluate(storedDrafts)).toBe(0);
  });

  test("opens from the row text on desktop and phone, shows the detail with pull request, blockers, and body, Open on GitHub, and Chat", async ({
    page,
  }) => {
    await page.route("**/api/workstreams/plants/garden/19/tasks/plants/garden/71", (route) =>
      route.fulfill({
        json: {
          data: {
            body: "### Instructions\n- Wear protective gloves.\n- Spread 5 cm of bark.",
            pullRequest: 85,
            pullRequestUrl: "https://github.com/plants/garden/pull/85",
          },
        },
      }),
    );

    // Desktop:
    await page.goto("/workstreams/plants/garden/19");
    await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
    const panel = page.getByRole("tabpanel", { name: "Tasks" }).filter({ visible: true });
    const rowButton = panel.getByRole("button", { name: /#71 Spread the bark/ });
    await expect(rowButton).toBeVisible();
    await rowButton.click();

    // Check detail view elements on desktop:
    const back = panel.getByRole("button", { name: "Back to the tasks" });
    await expect(back).toBeVisible();
    await expect(panel.getByRole("heading", { name: "#71 Spread the bark" })).toBeVisible();
    await expect(panel.getByText("open", { exact: true })).toBeVisible();
    await expect(panel.getByText("blocked by #70")).toBeVisible();
    const prLink = panel.getByRole("link", { name: "PR #85" });
    await expect(prLink).toBeVisible();
    await expect(prLink).toHaveAttribute("href", "https://github.com/plants/garden/pull/85");
    await expect(prLink).toHaveAttribute("target", "_blank");

    const githubLink = panel.getByRole("link", { name: "Open on GitHub" });
    await expect(githubLink).toBeVisible();
    await expect(githubLink).toHaveAttribute("href", "https://github.com/plants/garden/issues/71");
    await expect(githubLink).toHaveAttribute("target", "_blank");

    await expect(panel.getByRole("heading", { name: "Instructions" })).toBeVisible();
    await expect(panel.getByText("Wear protective gloves.")).toBeVisible();

    // "Chat" button adds task to composer
    const chatBtn = panel.getByRole("button", { name: "Chat", exact: true });
    await expect(chatBtn).toBeVisible();
    await chatBtn.click();
    const composer = page.locator("form:has(#chat-input)");
    await expect(composer.getByRole("button", { name: "Remove #71" })).toBeVisible();
    await expect(composer.getByText("Spread the bark")).toBeVisible();

    // Back button returns to task list:
    await back.click();
    await expect(panel.getByRole("button", { name: /#71 Spread the bark/ })).toBeVisible();
    await expect(panel.getByRole("button", { name: "Back to the tasks" })).toHaveCount(0);

    // Phone:
    await page.setViewportSize(phone);
    await page.goto("/workstreams/plants/garden/19");
    await page.getByRole("banner").getByRole("button", { name: "Tasks", exact: true }).click();
    const sheet = page.getByRole("dialog", { name: "Tasks" });
    await sheet.getByRole("button", { name: /#71 Spread the bark/ }).click();
    const sheetBack = sheet.getByRole("button", { name: "Back to the tasks" });
    await expect(sheetBack).toBeVisible();
    await expect(sheet.getByRole("heading", { name: "#71 Spread the bark" })).toBeVisible();
    await expect(sheet.getByRole("link", { name: "PR #85" })).toBeVisible();
    await expect(sheet.getByText("Wear protective gloves.")).toBeVisible();
    await sheetBack.click();
    await expect(sheet.getByRole("button", { name: /#71 Spread the bark/ })).toBeVisible();
  });

  test("the back button returns to the list at the same scroll position", async ({ page }) => {
    // Generate many tasks so the list scrolls
    const dummyTasks = Array.from({ length: 30 }, (_, i) => ({
      number: 100 + i,
      title: `Task ${100 + i}`,
      kind: "task",
      evergreen: false,
      state: "open",
      url: `https://github.com/plants/garden/issues/${100 + i}`,
      repository: "plants/garden",
      depth: 0,
      otherRepository: false,
      blockedBy: [],
      startWait: "",
      merging: false,
      pausedUntil: null,
      wait: "",
      implementer: null,
    }));

    await page.route("**/api/workstreams/plants/garden/19/tasks", async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { data: typeof dummyTasks };
      body.data.push(...dummyTasks);
      await route.fulfill({ response, json: body });
    });

    await page.route("**/api/workstreams/plants/garden/19/tasks/plants/garden/*", (route) =>
      route.fulfill({
        json: {
          data: {
            body: "Dummy task body",
            pullRequest: null,
            pullRequestUrl: null,
          },
        },
      }),
    );

    await page.goto("/workstreams/plants/garden/19");
    await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
    const panel = page.getByRole("tabpanel", { name: "Tasks" }).filter({ visible: true });

    // Wait for the tasks to load
    await expect(panel.getByRole("button", { name: /Task 120/ })).toBeVisible();

    // Scroll the list down
    await panel.evaluate((el) => {
      el.scrollTop = 200;
    });
    await expect.poll(() => panel.evaluate((el) => el.scrollTop)).toBe(200);

    // Open a task visible at this scroll position
    const target = panel.getByRole("button", { name: /Task 105/ });
    await expect(target).toBeInViewport();
    await target.click();
    const back = panel.getByRole("button", { name: "Back to the tasks" });
    await expect(back).toBeVisible();

    // Return to the list
    await back.click();
    await expect(target).toBeVisible();

    // Check scrollTop of the list
    await expect.poll(() => panel.evaluate((el) => el.scrollTop)).toBe(200);
  });

  test.describe("the composer of the view", () => {
    const issue = "https://github.com/plants/garden/issues/71";

    test.afterEach(async ({ page }) => {
      await page.evaluate(clearDrafts);
      await expect.poll(() => page.evaluate(storedDrafts)).toBe(0);
    });

    test("shows the draft of the Lead chat, and the Lead chat shows the draft of the view", async ({
      page,
    }) => {
      await openTaskDetail(page, "desktop");
      const view = page.locator("#side-task-input");
      const chat = page.locator("#chat-input");
      await expect(chat).toBeEditable();
      await view.fill("From the view");
      await expect(chat).toHaveValue("From the view");
      await chat.fill("From the chat");
      await expect(view).toHaveValue("From the chat");
    });

    test("adds the task card on the first letter, and a send from the view reaches the Lead chat", async ({
      page,
    }) => {
      const text = `A question about the bark ${Date.now()}.`;
      await openTaskDetail(page, "desktop");
      const view = page.locator("#side-task-input");
      const viewForm = page.locator("form:has(#side-task-input)");
      await expect(viewForm.getByRole("button", { name: "Remove #71" })).toHaveCount(0);
      await view.fill("A");
      await expect(viewForm.getByRole("button", { name: "Remove #71" })).toHaveCount(1);
      await expect(
        page.locator("form:has(#chat-input)").getByRole("button", { name: "Remove #71" }),
      ).toHaveCount(1);
      await view.fill(text);
      const messageSent = waitForMessageSent(page);
      await viewForm.getByRole("button", { name: "Send", exact: true }).click();
      expect((await messageSent).ok()).toBe(true);

      await expect
        .poll(() => storedItems(page, text))
        .toEqual([
          { reference: "#71", title: "Spread the bark", reason: expect.any(String), link: issue },
        ]);
      const bubble = page.getByRole("main").locator("[data-message]", { hasText: text });
      await expect(bubble).toHaveCount(1);
      await expect(bubble.getByRole("button", { name: /Spread the bark/ })).toBeVisible();
      await expect(view).toHaveValue("");
      await expect(page.getByRole("button", { name: "Back to the tasks" })).toBeVisible();
    });

    test("adds the task card again only after the view opens again", async ({ page }) => {
      await openTaskDetail(page, "desktop");
      const view = page.locator("#side-task-input");
      const chat = page.locator("#chat-input");
      const viewForm = page.locator("form:has(#side-task-input)");
      const remove = viewForm.getByRole("button", { name: "Remove #71" });
      await view.fill("A");
      await expect(remove).toHaveCount(1);
      await remove.click();
      await expect(remove).toHaveCount(0);
      await view.fill("AB");
      await expect(chat).toHaveValue("AB");
      await expect(remove).toHaveCount(0);

      await page.getByRole("button", { name: "Back to the tasks" }).click();
      await page
        .getByRole("tabpanel", { name: "Tasks" })
        .filter({ visible: true })
        .getByRole("button", { name: /#71 Spread the bark/ })
        .filter({ visible: true })
        .click();
      await expect(view).toBeEditable();
      await view.fill("ABC");
      await expect(remove).toHaveCount(1);
    });

    test("keeps the composer at the bottom while a long body scrolls", async ({ page }) => {
      await page.route("**/api/workstreams/plants/garden/19/tasks/plants/garden/71", (route) =>
        route.fulfill({
          json: {
            data: {
              body: Array.from({ length: 60 }, (_, i) => `Step ${i + 1} of the long plan.`).join(
                "\n\n",
              ),
              pullRequest: null,
              pullRequestUrl: null,
            },
          },
        }),
      );
      await page.goto("/workstreams/plants/garden/19");
      await page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }).click();
      await page
        .getByRole("tabpanel", { name: "Tasks" })
        .filter({ visible: true })
        .getByRole("button", { name: /#71 Spread the bark/ })
        .filter({ visible: true })
        .click();
      const view = page.locator("#side-task-input");
      await expect(page.getByText("Step 60 of the long plan.")).toBeAttached();
      await expect(view).toBeInViewport();
      await page.getByRole("tabpanel", { name: "Tasks" }).evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await expect(page.getByText("Step 60 of the long plan.")).toBeInViewport();
      await expect(view).toBeInViewport();
    });

    test("keeps the Tasks sheet of a phone open when the Owner types or sends", async ({
      page,
    }) => {
      const text = `A phone question ${Date.now()}.`;
      await openTaskDetail(page, "phone");
      const sheet = page.getByRole("dialog", { name: "Tasks" });
      const view = sheet.locator("#side-task-input");
      await view.fill("A");
      await expect(sheet.getByRole("button", { name: "Remove #71" })).toHaveCount(1);
      await expect(sheet.getByRole("heading", { name: "#71 Spread the bark" })).toBeVisible();
      await view.fill(text);
      const messageSent = waitForMessageSent(page);
      await sheet.getByRole("button", { name: "Send", exact: true }).click();
      expect((await messageSent).ok()).toBe(true);
      await expect
        .poll(() => storedItems(page, text))
        .toEqual([
          { reference: "#71", title: "Spread the bark", reason: expect.any(String), link: issue },
        ]);
      await expect(view).toHaveValue("");
      await expect(sheet.getByRole("heading", { name: "#71 Spread the bark" })).toBeVisible();
      await expect(sheet.getByRole("button", { name: "Back to the tasks" })).toBeVisible();
    });
  });
});

const cardsText = "About these cards.";

// The Lead chat of plants/garden#19 and the Coordinator chat get a sent message with a task, a pull request and an
// issue that is not a task.
async function routeTaskCards(page: Page) {
  await page.route("**/api/chat?*", async (route) => {
    const response = await route.fetch();
    const url = new URL(route.request().url());
    const body = (await response.json()) as { data: { messages: Record<string, unknown>[] } };
    if (!url.searchParams.has("before")) {
      body.data.messages.push({
        id: 1_000_000,
        action: null,
        author: "Owner",
        browserId: "",
        cancelledAt: null,
        deliveredAt: "2026-10-15T12:00:00Z",
        failedAt: null,
        images: 0,
        inboxItems: [
          {
            reference: "#71",
            title: "Spread the bark",
            reason: "open",
            link: "https://github.com/plants/garden/issues/71",
          },
          {
            reference: "PR #85",
            title: "Bark on the beds",
            reason: "open",
            link: "https://github.com/plants/garden/pull/85",
          },
          {
            reference: "#999",
            title: "Water the roses",
            reason: "open",
            link: "https://github.com/plants/garden/issues/999",
          },
        ],
        links: [],
        selections: [],
        displayOnly: false,
        organization: url.searchParams.get("organization") ?? "",
        question: null,
        repository: url.searchParams.get("repository") ?? "",
        stoppedAt: null,
        voice: false,
        voiceSeconds: 0,
        text: cardsText,
        time: "2026-10-15T12:00:00Z",
        workstream: Number(url.searchParams.get("workstream") ?? 0),
      });
    }
    await route.fulfill({ response, json: body });
  });
  await page.route("**/api/workstreams/plants/garden/19/tasks/plants/garden/71", (route) =>
    route.fulfill({
      json: {
        data: {
          body: "### Instructions\n- Wear protective gloves.",
          pullRequest: null,
          pullRequestUrl: null,
        },
      },
    }),
  );
}

const cardsBubble = (page: Page) =>
  page.getByRole("main").locator("[data-message]", { hasText: cardsText });

test.describe("a task card of the Lead chat", () => {
  test("opens the detail view of the task in the side panel, and the back button shows the list", async ({
    page,
  }) => {
    await routeTaskCards(page);
    await page.goto("/workstreams/plants/garden/19");
    const panel = page.getByRole("tabpanel", { name: "Tasks" }).filter({ visible: true });
    const card = cardsBubble(page).getByRole("button", { name: /Spread the bark/ });
    await card.click();
    await expect(panel.getByRole("heading", { name: "#71 Spread the bark" })).toBeVisible();
    await expect(panel.getByText("Wear protective gloves.")).toBeVisible();

    await panel.getByRole("button", { name: "Back to the tasks" }).click();
    await expect(panel.getByRole("button", { name: /#71 Spread the bark/ })).toBeVisible();
    await expect(panel.getByRole("heading", { name: "#71 Spread the bark" })).toHaveCount(0);

    await card.click();
    await expect(panel.getByRole("heading", { name: "#71 Spread the bark" })).toBeVisible();
  });

  test("selects the Tasks tab when the Agents tab is open", async ({ page }) => {
    await routeTaskCards(page);
    await page.goto("/workstreams/plants/garden/19");
    const card = cardsBubble(page).getByRole("button", { name: /Spread the bark/ });
    await expect(card).toBeVisible();
    await page.getByRole("tab", { name: "Agents" }).filter({ visible: true }).click();
    await expect(
      page.getByRole("tab", { name: "Agents" }).filter({ visible: true }),
    ).toHaveAttribute("aria-selected", "true");
    await card.click();
    await expect(
      page.getByRole("tab", { name: "Tasks" }).filter({ visible: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(
      page.getByRole("heading", { name: "#71 Spread the bark" }).filter({ visible: true }),
    ).toBeVisible();
  });

  test("keeps a pull request and an issue that is not a task as links", async ({ page }) => {
    await routeTaskCards(page);
    await page.goto("/workstreams/plants/garden/19");
    await expect(cardsBubble(page).getByRole("button", { name: /Spread the bark/ })).toBeVisible();
    const pullRequest = cardsBubble(page).getByRole("link", { name: /Bark on the beds/ });
    await expect(pullRequest).toHaveAttribute("href", "https://github.com/plants/garden/pull/85");
    await expect(pullRequest).toHaveAttribute("target", "_blank");
    const other = cardsBubble(page).getByRole("link", { name: /Water the roses/ });
    await expect(other).toHaveAttribute("href", "https://github.com/plants/garden/issues/999");
  });

  test("keeps a card of the Coordinator chat as a link", async ({ page }) => {
    await routeTaskCards(page);
    await page.goto("/chat");
    const coordinator = cardsBubble(page).getByRole("link", { name: /Spread the bark/ });
    await expect(coordinator).toHaveAttribute("href", "https://github.com/plants/garden/issues/71");
    await expect(coordinator).toHaveAttribute("target", "_blank");
    await expect(cardsBubble(page).getByRole("button")).toHaveCount(0);
  });

  test("opens the Tasks sheet of a phone on the detail view, and the back button shows the list", async ({
    page,
  }) => {
    await routeTaskCards(page);
    await page.setViewportSize(phone);
    await page.goto("/workstreams/plants/garden/19");
    await cardsBubble(page)
      .getByRole("button", { name: /Spread the bark/ })
      .click();
    const sheet = page.getByRole("dialog", { name: "Tasks" });
    await expect(sheet.getByRole("heading", { name: "#71 Spread the bark" })).toBeVisible();
    await expect(sheet.getByText("Wear protective gloves.")).toBeVisible();

    await sheet.getByRole("button", { name: "Back to the tasks" }).click();
    await expect(sheet.getByRole("button", { name: /#71 Spread the bark/ })).toBeVisible();
  });
});

test("answering a Lead question and completing a todo with a note from the tray show the Owner messages with their cards and Inbox status", async ({
  page,
}) => {
  await page.goto("/api/github/user-callback?code=shop-code");
  const questionQuery = new URLSearchParams({
    kind: "question",
    repository: "owner/shop",
    workstream: "12",
    issue: "7",
    title: "Add plan prices",
    reason: "The Lead asks a question",
    text: "Should prices show without tax?",
  });
  const todoQuery = new URLSearchParams({
    kind: "todo",
    repository: "owner/shop",
    workstream: "12",
    issue: "7",
    pullRequest: "44",
    title: "MOBIUS_SMTP_HOST",
    reason: "mandatory \u00b7 Deployment needs",
    text: "env_var: MOBIUS_SMTP_HOST",
  });
  const createdQuestion = await page.request.post(`/e2e/inbox-items?${questionQuery}`);
  expect(createdQuestion.ok()).toBe(true);
  const questionId = Number(await createdQuestion.text());
  const createdTodo = await page.request.post(`/e2e/inbox-items?${todoQuery}`);
  expect(createdTodo.ok()).toBe(true);
  const todoId = Number(await createdTodo.text());

  try {
    await page.goto(shop);
    const main = page.getByRole("main");
    const tray = main.getByRole("list", { name: "Pending actions" });
    const dialog = page.getByRole("dialog");

    const questionRow = tray.getByRole("listitem").filter({ hasText: "Add plan prices" });
    await expect(questionRow).toBeVisible();
    await questionRow.getByRole("button", { name: "Answer" }).click();
    const answerText = "Yes, show prices without tax.";
    await dialog.getByRole("textbox", { name: "Your answer" }).fill(answerText);
    const answered = page.waitForResponse(`**/api/inbox/${questionId}/answer`);
    await dialog.getByRole("button", { name: "Send", exact: true }).click();
    expect((await answered).status()).toBe(200);
    await expect(dialog).toHaveCount(0);

    const answerMessage = main.locator("[data-message]", { hasText: answerText });
    await expect(answerMessage).toBeVisible();
    await expect(answerMessage.getByText("#7", { exact: true })).toBeVisible();
    await expect(answerMessage.getByText("Add plan prices")).toBeVisible();
    await expect(answerMessage.getByText("The Lead asks a question")).toBeVisible();
    await expect(
      answerMessage.getByRole("img", { name: /^Sent from the Inbox at / }),
    ).toBeVisible();

    const todoRow = tray.getByRole("listitem").filter({ hasText: "Deployment todos" });
    await expect(todoRow).toBeVisible();
    await todoRow.getByRole("button", { name: "Complete todos (1)" }).click();
    await dialog.getByRole("button", { name: "MOBIUS_SMTP_HOST" }).click();
    const todoNote = "Set MOBIUS_SMTP_HOST to smtp.example.com.";
    await dialog.getByRole("textbox", { name: "Note" }).fill(todoNote);
    const done = page.waitForResponse(`**/api/inbox/${todoId}/done`);
    await dialog.getByRole("button", { name: "Send", exact: true }).click();
    expect((await done).status()).toBe(200);
    await expect(dialog).toHaveCount(0);

    const todoMessage = main.locator("[data-message]", { hasText: todoNote });
    await expect(todoMessage).toBeVisible();
    await expect(todoMessage.getByText("PR #44", { exact: true })).toBeVisible();
    await expect(todoMessage.getByText("MOBIUS_SMTP_HOST", { exact: true })).toBeVisible();
    await expect(todoMessage.getByText("mandatory \u00b7 Deployment needs")).toBeVisible();
    await expect(todoMessage.getByRole("img", { name: /^Sent from the Inbox at / })).toBeVisible();
    await expect(
      main.locator("[data-message]", {
        hasText: 'You marked the todo "MOBIUS_SMTP_HOST" of PR #44 Add plan prices as done.',
      }),
    ).toBeVisible();
    await page.evaluate(clearDrafts);
  } finally {
    await page.request.delete(`/e2e/inbox-items/${questionId}`);
    await page.request.delete(`/e2e/inbox-items/${todoId}`);
  }
});
