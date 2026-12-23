import { expect, type Page } from "@playwright/test";

// The Owner messages that the fake Coordinator of TestServer answers with a tool call.
export const draftWorkstream = "Draft the Workstream for gift cards.";
export const draftTea = "Draft the Workstream for tea.";
export const keepPrices = "Tell the Lead of #14 to keep the prices in cents.";
export const dropColumn = "Tell the Lead of #14 to drop the old price column.";
export const addHistory = "Tell the Lead of #14 to add a price history.";
export const addHistoryTable = "Tell the Lead of #14 to add a price history table.";
export const editBrief = "Edit the Brief of the Lead of #14.";
export const editBriefRule = "Edit the Brief rule of the Lead of #14.";
export const editBriefTable = "Edit the Brief table of the Lead of #14.";
export const renameWorkstream = "Rename the Workstream of the Lead of #14.";
export const askRenewals = "Ask the Owner about the renewals.";
export const closeRenewals = "Close the question about the renewals.";
export const restoreBriefMessage = "Restore the Brief of the Lead of #14.";
export const changeRecurring = "Change the recurring task of the Lead of #14.";
export const deleteRecurring = "Delete the recurring task of the Lead of #14.";
export const messageLeadOfTwelve = "Tell the Lead of #12 to wait for the migration.";
export const stopUnknown = "Tell the Lead of #9999 to stop.";
export const askStore = "Ask which store and which checks.";
export const askDraft = "Ask whether to draft the Workstream.";
export const withdrawDraft = "Withdraw the question about the draft.";

// The texts of the questions that the fake Coordinator asks.
export const storeQuestion = "Which store?";
export const checksQuestion = "Which checks?";
export const draftQuestion = "Should I draft the Workstream now?";

// A text of the arguments of each call, to find its card.
export const draftText = "Let customers buy a gift card";
export const teaText = "Sell tea in the shop.";
export const keepText = "The Owner decided that the prices stay in cents.";
export const dropText = "Drop the old price column of the plan table";
export const waitText = "Wait for the migration of #14 before you start the price table.";
export const unknownText = "Stop the work.";

export const briefTitle = "Change the Brief of #14 Early renewals";
export const titleActionTitle = "Change the title of #14 Early renewals";
export const changeRecurringTitle = "Change the recurring task 3";
export const deleteRecurringTitle = "Delete the recurring task 3";
export const createTitle = 'Create the Workstream "Gift cards"';
export const teaTitle = 'Create the Workstream "Tea"';
export const leadTitle = "Message to the Lead of #14 Early renewals";
export const leadToLeadTitle = "Message to the Lead of #12 Integrate loyalty plans";
export const unknownTitle = "Message to the Lead of #9999 Old plans";

// The call of stopUnknown holds an action only for an open Workstream. The approval fails after the Workstream closes.
export async function openUnknownWorkstream(page: Page) {
  const query = new URLSearchParams({ title: "Old plans" });
  expect((await page.request.put(`/e2e/workstreams/owner/shop/9999?${query}`)).ok()).toBe(true);
}

export async function closeUnknownWorkstream(page: Page) {
  expect((await page.request.delete("/e2e/workstreams/owner/shop/9999")).ok()).toBe(true);
}

export async function ask(page: Page, text: string) {
  await page.getByRole("textbox", { name: "Message to the Coordinator" }).fill(text);
  await page.getByRole("button", { name: "Send", exact: true }).click();
}

// The newest card with this title. A card shows the title of its action and no argument.
export const cardOf = (page: Page, title: string) =>
  page.locator("[data-action]").filter({ hasText: title }).last();

// The tests have no DOM types, so the call is a script. The device login of the page is a cookie that page.request does
// not have.
async function api<T>(page: Page, method: string, path: string, body?: object) {
  const init = JSON.stringify({
    method,
    headers: { "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  return (await page.evaluate(
    `fetch(${JSON.stringify(path)}, ${init}).then(async (response) => ({ status: response.status, data: response.status === 204 ? null : (await response.json()).data }))`,
  )) as { status: number; data: T };
}

// A decision on an action has a multipart body.
async function decide<T>(page: Page, path: string) {
  return (await page.evaluate(
    `fetch(${JSON.stringify(path)}, { method: "POST", body: (() => { const form = new FormData(); form.append("message", ""); return form })() }).then(async (response) => ({ status: response.status, data: (await response.json()).data }))`,
  )) as { status: number; data: T };
}

const coordinatorChat = "/api/chat?organization=owner&repository=&workstream=0";

// Sends the text to the Coordinator chat without the composer.
export async function sendToCoordinator(page: Page, text: string) {
  await page.evaluate(`(() => {
    const form = new FormData()
    form.append('organization', 'owner')
    form.append('repository', '')
    form.append('workstream', '0')
    form.append('id', crypto.randomUUID())
    form.append('text', ${JSON.stringify(text)})
    return fetch('/api/chat/messages', { method: 'POST', body: form })
  })()`);
}

// Sends the text to the Lead chat of owner/shop#14 without the composer.
export async function sendToLead(page: Page, text: string) {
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

// Sets the Brief of owner/shop#14 back to its first text. The fake Lead proposes the first text, and the call approves
// the action.
export async function restoreBrief(page: Page) {
  await sendToLead(page, restoreBriefMessage);
  let id = 0;
  await expect
    .poll(async () => {
      const inbox = await api<{ action: { id: number; tool: string; state: string } | null }[]>(
        page,
        "GET",
        "/api/inbox",
      );
      const pending = inbox.data.find(
        (item) => item.action?.tool === "edit_workstream" && item.action.state === "pending",
      );
      id = pending?.action?.id ?? 0;
      return id;
    })
    .not.toBe(0);
  const approved = await decide<{ state: string }>(page, `/api/actions/${id}/approve`);
  expect(approved.data.state).toBe("done");
}

// The texts of the Owner messages of the Coordinator chat.
export async function ownerTexts(page: Page) {
  const chat = await api<{ messages: { author: string; text: string }[] }>(
    page,
    "GET",
    coordinatorChat,
  );
  return chat.data.messages.filter((message) => message.author === "Owner").map(({ text }) => text);
}

// Waits until the agent has answered each message of chat, and gives the last message.
export async function idle(page: Page, chat = coordinatorChat) {
  const read = async () =>
    (await api<{ writing: boolean; messages: { id: number }[] }>(page, "GET", chat)).data;
  await expect.poll(async () => (await read()).writing).toBe(false);
  return (await read()).messages.at(-1);
}

// Marks each message of the Coordinator chat as seen, after the Coordinator has answered each message.
export async function seen(page: Page) {
  const last = await idle(page);
  if (last) {
    const res = await api(page, "POST", "/api/chat/seen", {
      organization: "owner",
      repository: "",
      workstream: 0,
      message: last.id,
    });
    expect(res.status).toBe(204);
  }
}

// Rejects each pending action, so that a test leaves no action and no unread message. An action that the server
// runs now stays pending until it ends, and its reject gives 409. The next read shows its end.
export async function settle(page: Page) {
  await expect
    .poll(async () => {
      const inbox = await api<{ action: { id: number; state: string } | null }[]>(
        page,
        "GET",
        "/api/inbox",
      );
      const pending = inbox.data.filter((item) => item.action?.state === "pending");
      for (const item of pending) {
        await decide(page, `/api/actions/${item.action?.id}/reject`);
      }
      return pending.length;
    })
    .toBe(0);
  await seen(page);
}

// The sample Inbox item of the Triager. The test server has no Triager session.
const triagerAction = {
  id: 33,
  role: "triager",
  tool: "message_lead",
  arguments: [
    { name: "workstream", value: "12", labels: [] },
    { name: "text", value: "Change the price column of the plan table to an integer.", labels: [] },
  ],
  state: "pending",
  error: "",
  result: "",
  message: "",
  oldBrief: "",
  oldTitle: "",
  oldRecurringText: "",
  oldRecurringCron: "",
  sender: null,
  time: "2026-10-15T11:55:00Z",
  decidedAt: null,
};

export const triagerItem = {
  dismissedAt: null,
  answer: "",
  blockingTodos: [],
  mergeRefusal: "",
  merging: false,
  mergeQueuePlace: null,
  mergeQueueSize: 0,
  todo: null,
  withdrawn: false,
  questions: [],
  id: 333,
  organization: "owner",
  repository: "owner/shop",
  workstreamRepository: "owner/shop",
  workstream: 12,
  issue: 61,
  kind: "approval",
  time: triagerAction.time,
  title: "Message to the Lead of #12 Integrate loyalty plans",
  reason: "Waits for your approval",
  text: "workstream: 12",
  link: "https://github.com/owner/shop/issues/61",
  pullRequest: 0,
  pullRequestUrl: "",
  reportUrl: "",
  action: triagerAction,
};
