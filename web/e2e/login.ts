import { expect, type Page } from "@playwright/test";

// Each SQLite lock wait takes up to 5 s, and a busy login write retries up to 15 s.
const loginTimeoutMs = 20_000;

export async function submitLogin(page: Page) {
  await page.getByLabel("Access password").fill("correct horse");
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page.getByLabel("Access password")).toBeHidden({ timeout: loginTimeoutMs });
}

export async function logIn(page: Page) {
  await page.goto("/github");
  await submitLogin(page);
}
