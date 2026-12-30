import { expect, type Page, type Request, type Response } from "@playwright/test";

const loginPath = "/api/login";
const maxBodyChars = 256;
const diagnosticWaitMs = 3000;

function isLoginRequest(request: Request): boolean {
  if (request.method() !== "POST") {
    return false;
  }
  try {
    return new URL(request.url()).pathname === loginPath;
  } catch {
    return false;
  }
}

function boundText(text: string): string {
  if (text.length <= maxBodyChars) {
    return text;
  }
  return `${text.slice(0, maxBodyChars)}...`;
}

const noop = () => {};

// Keeps the 5 s check of the password field; waits up to diagnosticWaitMs only after a failure to read a late response.
export async function submitLogin(page: Page) {
  let sent = false;
  let result: { status: number; body: string } | undefined;
  let failure: string | undefined;
  let settle = noop;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });

  const onRequest = (request: Request) => {
    if (isLoginRequest(request)) {
      sent = true;
    }
  };
  const onResponse = (response: Response) => {
    if (!isLoginRequest(response.request())) {
      return;
    }
    const status = response.status();
    if (status === 204 || status === 304) {
      result = { status, body: "" };
      settle();
      return;
    }
    void response
      .text()
      .then((text) => boundText(text))
      .catch((readError) => `read error: ${String(readError)}`)
      .then((body) => {
        result = { status, body };
        settle();
      });
  };
  const onFailed = (request: Request) => {
    if (!isLoginRequest(request)) {
      return;
    }
    failure = request.failure()?.errorText ?? "request failed";
    settle();
  };
  const onClose = () => {
    settle();
  };

  page.on("request", onRequest);
  page.on("response", onResponse);
  page.on("requestfailed", onFailed);
  page.once("close", onClose);
  try {
    await page.getByLabel("Access password").fill("correct horse");
    await page.getByRole("button", { name: "Log in" }).click();
    await expect(page.getByLabel("Access password")).toBeHidden();
  } catch (error) {
    if (sent && result === undefined && failure === undefined && !page.isClosed()) {
      await Promise.race([
        settled,
        new Promise<void>((resolve) => setTimeout(resolve, diagnosticWaitMs)),
      ]);
    }
    let detail = "POST /api/login was not sent.";
    if (result !== undefined) {
      detail = `POST /api/login returned ${result.status}${result.body ? `: ${result.body}` : " (empty body)"}.`;
    } else if (failure !== undefined) {
      detail = `POST /api/login failed: ${failure}.`;
    } else if (sent) {
      detail = `POST /api/login gave no response within ${diagnosticWaitMs} ms after the wait ended.`;
    }
    if (error instanceof Error) {
      error.message = `${error.message}\n${detail}`;
      throw error;
    }
    throw new Error(`${String(error)}\n${detail}`, { cause: error });
  } finally {
    page.off("request", onRequest);
    page.off("response", onResponse);
    page.off("requestfailed", onFailed);
    page.off("close", onClose);
  }
}

export async function logIn(page: Page) {
  await page.goto("/github");
  await submitLogin(page);
}
