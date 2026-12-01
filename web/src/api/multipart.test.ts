import { afterEach, describe, expect, it } from "bun:test";
import { stubGlobal, unstubAllGlobals } from "@/testing/globals";
import {
  answerInboxItem,
  approveAction,
  doneInboxItem,
  rejectAction,
  sendChat,
  type ChatInboxItem,
  type ChatSelection,
} from "./api.gen";

const inboxItems: ChatInboxItem[] = [
  {
    link: "https://github.com/plants/garden/issues/1",
    reason: "Waits",
    reference: "#1",
    title: "A",
  },
  { link: "", reason: "Failed", reference: "PR #2", title: "B" },
];

const selections: ChatSelection[] = [
  {
    context: "First paragraph",
    link: "https://github.com/plants/garden/issues/1",
    messageAuthor: "",
    messageId: 0,
    part: "brief",
    reference: "#1",
    source: "task",
    text: "First",
  },
  {
    context: "Second paragraph",
    link: "",
    messageAuthor: "Lead",
    messageId: 7,
    part: "",
    reference: "",
    source: "message",
    text: "Second",
  },
];

const sentForm = async (send: () => Promise<unknown>) => {
  let sent: FormData | undefined;
  stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    if (init.body instanceof FormData) {
      sent = init.body;
    }
    return Response.json({ data: {} });
  });
  await send();
  if (!sent) {
    throw new Error("The request has no FormData body.");
  }
  return sent;
};

const parts = (form: FormData, name: string) =>
  form.getAll(name).map((part) => {
    if (typeof part !== "string") {
      throw new Error(`The part ${name} is not a string.`);
    }
    return JSON.parse(part);
  });

const calls = [
  {
    name: "sendChat",
    send: () => sendChat({ id: "m1", text: "Hello", inboxItems, selections }),
  },
  {
    name: "approveAction",
    send: () => approveAction(1, { inboxItems, selections }),
  },
  {
    name: "rejectAction",
    send: () => rejectAction(1, { inboxItems, selections }),
  },
  {
    name: "answerInboxItem",
    send: () => answerInboxItem(1, { inboxItems, selections }),
  },
  {
    name: "doneInboxItem",
    send: () => doneInboxItem(1, { inboxItems, selections }),
  },
];

describe("the multipart parts of the Inbox items and the selections", () => {
  afterEach(() => {
    unstubAllGlobals();
  });

  it.each(calls)("$name sends one part for each Inbox item", async ({ send }) => {
    const form = await sentForm(send);

    expect(parts(form, "inboxItems")).toEqual(inboxItems);
  });

  it.each(calls)("$name sends one part for each selection", async ({ send }) => {
    const form = await sentForm(send);

    expect(parts(form, "selections")).toEqual(selections);
  });
});
