import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { stubGlobal, unstubAllGlobals } from "@/testing/globals";
import { currentInbox, dropMarks, hideInboxItem, loadInbox, restoreInboxItem } from "./inbox";

const row = {
  number: 5,
  pullRequest: null,
  pullRequestUrl: null,
  question: true,
  reason: "",
  repository: "owner/shop",
  stopped: false,
  title: "",
  url: "",
  workstream: 12,
};

describe("the mark of an answered issue", () => {
  it("ends when a new list of needs-human issues has no row of the issue", () => {
    hideInboxItem({ id: 301, repository: "owner/shop", issue: 5 });

    dropMarks([row]);
    expect(currentInbox().answered.map((other) => other.mark)).toEqual([true]);

    dropMarks([]);
    expect(currentInbox().answered.map((other) => other.mark)).toEqual([false]);
    expect(currentInbox().answered.map((other) => other.item)).toEqual([true]);

    restoreInboxItem(301);
    expect(currentInbox().answered).toEqual([]);
  });
});

const stored = {
  id: 4,
  kind: "question",
  action: null,
  answer: "",
  blockingTodos: [],
  dismissedAt: null,
  issue: 0,
  link: "",
  mergeRefusal: "",
  merging: false,
  mergeQueuePlace: null,
  mergeQueueSize: 0,
  organization: "owner",
  pullRequest: 0,
  pullRequestUrl: "",
  questions: [],
  reason: "",
  reportUrl: "",
  repository: "owner/shop",
  text: "",
  time: "2026-11-04T08:00:00Z",
  title: "",
  todo: null,
  withdrawn: false,
  workstream: 1,
  workstreamRepository: "owner/shop",
};

// The HTTP client keeps the first fetch that it reads, so the stub is one function and each test sets its answer.
let answer: () => Promise<Response> | Response = () => Response.json({ data: [] });

describe("the read of the Inbox", () => {
  beforeAll(() => {
    stubGlobal("location", new URL("http://localhost/"));
    stubGlobal("fetch", async () => answer());
  });

  afterAll(() => {
    unstubAllGlobals();
  });

  it("gives the items that the server answers", async () => {
    answer = () => Response.json({ data: [stored] });

    await Effect.runPromise(loadInbox());

    expect(currentInbox().items.map((item) => item.id)).toEqual([4]);
  });

  it("keeps the items when the request fails", async () => {
    answer = () => Response.json({ data: [stored] });
    await Effect.runPromise(loadInbox());
    const before = currentInbox();
    answer = () => Promise.reject(new TypeError("offline"));

    await Effect.runPromise(loadInbox());

    expect(currentInbox()).toBe(before);
  });

  it("keeps the items when the server answers with an error", async () => {
    const before = currentInbox();
    answer = () => Response.json({ error: "boom" }, { status: 500 });

    await Effect.runPromise(loadInbox());

    expect(currentInbox()).toBe(before);
  });
});
