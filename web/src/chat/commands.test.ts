import { Effect } from "effect";
import { beforeEach, describe, expect, it, mock } from "bun:test";
import { stubGlobal } from "@/testing/globals";
import * as api from "@/api/api.gen";
import * as draft from "@/lib/draft";
import * as realVoice from "@/lib/voice";
import { emptyDraft, type Draft } from "@/lib/draft";

const mocks = {
  approveAction: mock(),
  rejectAction: mock(),
  hideInboxItem: mock(),
  restoreInboxItem: mock(),
  showRecord: mock(),
  updates: [] as Array<(draft: Draft) => Draft>,
};

mock.module("@/api/api.gen", () => ({
  ...api,
  approveAction: mocks.approveAction,
  rejectAction: mocks.rejectAction,
}));
mock.module("@/lib/draft", () => ({
  ...draft,
  updateDraft: (_key: string, update: (draft: Draft) => Draft) => {
    mocks.updates.push(update);
    return Promise.resolve();
  },
}));
mock.module("@/lib/inbox", () => ({
  hideInboxItem: mocks.hideInboxItem,
  restoreInboxItem: mocks.restoreInboxItem,
}));
mock.module("@/lib/notice", () => ({ showRecord: mocks.showRecord }));
mock.module("@/lib/voice", () => ({
  ...realVoice,
  resend: mock(),
  stopVoice: mock(),
  toggleVoice: mock(),
}));

const { AnswerInboxItem, ApproveAction, DoneInboxItem, RejectAction } = await import("./commands");

const image = new File(["x"], "a.png", { type: "image/png" });
const inboxItem = { id: 3, reference: "#3", title: "Plan", reason: "Why", link: "https://x/3" };
const selection = {
  id: "s1",
  source: "message" as const,
  text: "Part",
  context: "A part of the message.",
  reference: "",
  link: "",
  part: "",
  messageId: 5,
  messageAuthor: "Lead",
};
const parts = {
  images: [image],
  inboxItems: [inboxItem],
  selections: [selection],
  voice: true,
  voiceSeconds: 12,
};
const body = {
  images: [image],
  inboxItems: [{ reference: "#3", title: "Plan", reason: "Why", link: "https://x/3" }],
  selections: [
    {
      source: "message",
      text: "Part",
      context: "A part of the message.",
      reference: "",
      link: "",
      part: "",
      messageId: 5,
      messageAuthor: "Lead",
    },
  ],
  voice: true,
  voiceSeconds: 12,
};
const target = { id: 7, repository: "owner/shop", issue: 45 };
const refused = { status: 500, data: { error: "The server failed." } };

const run = (command: { effect: Effect.Effect<unknown> }) => Effect.runPromise(command.effect);

const sentForms: FormData[] = [];
const answer = { response: Response.json({}) };

// The HTTP client keeps the first fetch that it reads, so the stub is one function and each test sets its answer.
stubGlobal("location", new URL("http://localhost/"));
stubGlobal("fetch", async (_input: URL, init: RequestInit) => {
  if (init.body instanceof FormData) {
    sentForms.push(init.body);
  }
  return answer.response;
});

const stubDone = (response: Response) => {
  answer.response = response;
};

const entry = {
  id: 7,
  kind: "todo",
  organization: "owner",
  repository: "owner/shop",
  workstreamRepository: "owner/shop",
  workstream: 20,
  issue: 45,
  title: "Todo",
  reason: "Why",
  text: "",
  link: "",
  pullRequest: 9,
  pullRequestUrl: "",
  reportUrl: "",
  time: "2026-12-01T10:00:00Z",
  dismissedAt: "2026-12-01T11:00:00Z",
  merging: false,
  mergeRefusal: "",
  questions: [],
  answer: "",
  withdrawn: false,
  action: null,
  todo: null,
  blockingTodos: [],
  mergeQueuePlace: null,
  mergeQueueSize: 0,
};

const answerResponse = () =>
  Response.json({ data: { url: "" }, record: "You answered the Lead." }, { status: 200 });

const recordResponse = () =>
  Response.json({ data: entry, record: "You marked it as done." }, { status: 200 });

beforeEach(() => {
  sentForms.length = 0;
  mock.clearAllMocks();
  mocks.updates.length = 0;
});

describe("the requests of the answer panel", () => {
  it("gives the images, the Inbox items, the selections and the voice mark to the answer", async () => {
    stubDone(answerResponse());

    await run(AnswerInboxItem({ ...target, answer: "Yes", ...parts }));

    const [form] = sentForms;
    expect(form?.get("text")).toBe("Yes");
    expect(form?.getAll("images")).toHaveLength(1);
    expect(form?.getAll("inboxItems").map((part) => JSON.parse(String(part)))).toEqual(
      body.inboxItems,
    );
    expect(form?.getAll("selections").map((part) => JSON.parse(String(part)))).toEqual(
      body.selections,
    );
    expect(form?.get("voice")).toBe("true");
    expect(form?.get("voiceSeconds")).toBe("12");
  });

  it("shows the Record text of an answer that succeeded as the notice", async () => {
    stubDone(answerResponse());

    await run(AnswerInboxItem({ ...target, answer: "Yes", ...parts }));

    expect(mocks.showRecord).toHaveBeenCalledWith("You answered the Lead.");
  });

  it("shows no notice for an answer that the server refuses", async () => {
    stubDone(Response.json({ error: "The server failed." }, { status: 409 }));

    await run(AnswerInboxItem({ ...target, answer: "Yes", ...parts }));

    expect(mocks.showRecord).not.toHaveBeenCalled();
  });

  it("gives the same parts to the note of a done item", async () => {
    stubDone(recordResponse());

    await run(DoneInboxItem({ ...target, note: "Done it", ...parts }));

    const [form] = sentForms;
    expect(form?.get("note")).toBe("Done it");
    expect(form?.getAll("images")).toHaveLength(1);
    expect(form?.getAll("inboxItems").map((part) => JSON.parse(String(part)))).toEqual(
      body.inboxItems,
    );
    expect(form?.getAll("selections").map((part) => JSON.parse(String(part)))).toEqual(
      body.selections,
    );
    expect(form?.get("voice")).toBe("true");
    expect(form?.get("voiceSeconds")).toBe("12");
  });

  it("shows the Record text of a done item as the notice", async () => {
    stubDone(recordResponse());

    await run(DoneInboxItem({ ...target, note: "Done it", ...parts }));

    expect(mocks.showRecord).toHaveBeenCalledWith("You marked it as done.");
  });

  it("gives the same parts to the message of an approval and of a rejection", async () => {
    const decision = {
      actionId: 42,
      inboxItemId: 7,
      repository: "owner/shop",
      issue: 45,
      text: "Go",
      ...parts,
    };
    mocks.approveAction.mockResolvedValue(refused);
    mocks.rejectAction.mockResolvedValue(refused);

    await run(ApproveAction(decision));
    await run(RejectAction(decision));

    expect(mocks.approveAction).toHaveBeenCalledWith(42, { message: "Go", ...body });
    expect(mocks.rejectAction).toHaveBeenCalledWith(42, { message: "Go", ...body });
  });

  it("puts the text and all parts back in the draft when the answer fails", async () => {
    stubDone(Response.json({ error: "The server failed." }, { status: 409 }));

    await run(AnswerInboxItem({ ...target, answer: "Yes", ...parts }));

    const [clear, restore] = mocks.updates;
    const typedMeanwhile = { ...emptyDraft, text: "More." };
    expect(clear(typedMeanwhile)).toMatchObject({ text: "", images: [], inboxItems: [] });
    const restored = restore({ ...emptyDraft });
    expect(restored.text).toBe("Yes");
    expect(restored.images).toEqual([image]);
    expect(restored.inboxItems).toEqual([inboxItem]);
    expect(restored.selections).toEqual([selection]);
    expect(restored.voice?.state).toBe("ready");
    expect(restored.voice?.seconds).toBe(12);
    expect(mocks.restoreInboxItem).toHaveBeenCalledWith(7);
  });

  it("puts all parts of a done item back in the draft when the request fails", async () => {
    stubDone(Response.json({ error: "The server failed." }, { status: 409 }));

    await run(DoneInboxItem({ ...target, note: "Done it", ...parts }));

    const restored = mocks.updates[1]({ ...emptyDraft });
    expect(restored.text).toBe("Done it");
    expect(restored.images).toEqual([image]);
    expect(restored.inboxItems).toEqual([inboxItem]);
    expect(restored.selections).toEqual([selection]);
    expect(restored.voice?.seconds).toBe(12);
  });

  it("keeps the draft of a decision that the server refuses", async () => {
    mocks.approveAction.mockResolvedValue(refused);

    await run(
      ApproveAction({
        actionId: 42,
        inboxItemId: 7,
        repository: "owner/shop",
        issue: 45,
        text: "Go",
        ...parts,
      }),
    );

    expect(mocks.updates).toEqual([]);
  });
});
