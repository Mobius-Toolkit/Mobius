import { expect, test } from "@playwright/test";
import { logIn } from "./login.js";

test.describe("authenticated", () => {
  test.beforeEach(async ({ page }) => {
    await logIn(page);
  });

  test("the Workstreams page shows a clear error for an HTML 502 answer and removes it after a good answer", async ({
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
    let unavailable = true;
    await page.route("**/api/workstreams", (route) =>
      unavailable
        ? route.fulfill({
            status: 502,
            contentType: "text/html",
            body: "<html><body>Bad Gateway</body></html>",
          })
        : route.continue(),
    );
    const main = page.getByRole("main");

    await page.goto("/workstreams");

    await expect(main.getByText("The server is not available (502).")).toBeVisible();
    await expect(main.getByText("SyntaxError")).toHaveCount(0);

    unavailable = false;
    const reloaded = page.waitForResponse("**/api/workstreams");
    await page.evaluate(
      `window.appSources.forEach((source) => source.dispatchEvent(new MessageEvent('workstreams', { data: '{}' })))`,
    );
    await reloaded;

    await expect(main.getByText("Seasonal prices")).toBeVisible();
    await expect(main.getByText("The server is not available (502).")).toHaveCount(0);
    await page.unroute("**/api/workstreams");
  });
});

test("a failed login check includes the status and bounded body of POST /api/login", async ({
  page,
}) => {
  const longBody = "A".repeat(400);
  await page.route("**/api/login", async (route) => {
    await new Promise<void>((resolve) => setTimeout(resolve, 5100));
    await route.fulfill({ status: 500, contentType: "text/plain", body: longBody });
  });
  let message = "";
  try {
    await logIn(page);
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  } finally {
    await page.unroute("**/api/login");
  }
  expect(message).toContain(`POST /api/login returned 500: ${"A".repeat(256)}...`);
  expect(message).not.toContain("A".repeat(257));
});
