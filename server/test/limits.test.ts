import { assert, describe, it } from "@effect/vitest";
import { DateTime, Option } from "effect";
import { detect, noTimeWait, pauseText, resetIn, resetsAt } from "../src/pauses/Limits.ts";

const at = (text: string) => DateTime.makeUnsafe(text);
const now = at("2026-09-28T10:00:00Z");
const iso = (value: Option.Option<DateTime.Utc>) =>
  Option.match(value, { onNone: () => "none", onSome: DateTime.formatIso });
const minutesLater = (start: DateTime.Utc, minutes: number) =>
  DateTime.formatIso(DateTime.add(start, { minutes }));

const error = (code: number, message: string, data: object | null = null) => ({
  code,
  message,
  data: data === null ? null : JSON.stringify(data),
});

const rateLimit = { errorKind: "rate_limit" };
const none = Option.none<DateTime.Utc>();

describe("the usage limits of the Harnesses", () => {
  it("Claude Code takes the reset time of the usage update", () => {
    const hint = at("2026-09-28T13:00:00Z");
    const until = detect(
      "claude-code",
      error(-32603, "Internal error", rateLimit),
      Option.some(hint),
      now,
    );
    assert.strictEqual(iso(until), "2026-09-28T13:00:00.000Z");
  });

  it("Claude Code reads the reset time in the text", () => {
    const limit = error(-32603, "Claude usage limit reached. Your limit resets 3pm.", rateLimit);
    const early = error(-32603, "Your limit resets 9:30am", rateLimit);
    assert.strictEqual(iso(detect("claude-code", limit, none, now)), "2026-09-28T15:00:00.000Z");
    assert.strictEqual(iso(detect("claude-code", early, none, now)), "2026-09-29T09:30:00.000Z");
  });

  it("Claude Code with no time waits 30 minutes, and another error is no limit", () => {
    const limit = error(-32603, "Rate limit", rateLimit);
    const other = error(-32603, "Internal error", { errorKind: "overloaded" });
    assert.strictEqual(iso(detect("claude-code", limit, none, now)), minutesLater(now, 30));
    assert.isTrue(Option.isNone(detect("claude-code", other, none, now)));
  });

  it("Antigravity reads the days and the hours", () => {
    const limit = error(-32603, "Usage Limit Reached. Your quota will reset in 2 days, 3 hours.");
    const other = error(-32603, "Model is busy");
    assert.strictEqual(iso(detect("antigravity", limit, none, now)), "2026-09-30T13:00:00.000Z");
    assert.isTrue(Option.isNone(detect("antigravity", other, none, now)));
  });

  it("reset in reads the minutes and the seconds", () => {
    const start = at("2026-11-03T10:00:00Z");
    assert.strictEqual(
      iso(resetIn("Your limit will reset in 35 minutes, 32 seconds.", start)),
      "2026-11-03T10:35:32.000Z",
    );
    assert.strictEqual(
      iso(resetIn("Your limit will reset in 45 seconds.", start)),
      "2026-11-03T10:00:45.000Z",
    );
    assert.isTrue(Option.isNone(resetIn("No time here.", start)));
  });

  it("Devin takes the retry time and waits 30 minutes with no time", () => {
    const limit = error(-32011, "Rate limited", { retryAfterSeconds: 600 });
    const noTime = error(-32011, "Rate limited");
    const other = error(-32603, "Internal error", { retryAfterSeconds: 600 });
    assert.strictEqual(iso(detect("devin", limit, none, now)), minutesLater(now, 10));
    assert.strictEqual(iso(detect("devin", noTime, none, now)), minutesLater(now, 30));
    assert.isTrue(Option.isNone(detect("devin", other, none, now)));
  });

  it("dsh waits 30 minutes on a balance or rate limit error of a failed turn", () => {
    for (const message of [
      "Internal error: turn failed: Insufficient Balance",
      "Internal error: turn failed: Rate Limit Reached",
      "Internal error: turn failed: DeepSeek Messages request failed (429)",
      "Internal error: turn failed: DeepSeek Messages request failed (402)",
      "Internal error: turn failed: llm-deepseek: Your quota exceeded",
      "Internal error: turn failed: llm-deepseek: out of credits",
    ]) {
      assert.strictEqual(
        iso(detect("dsh", error(-32603, message), none, now)),
        minutesLater(now, 30),
      );
    }
  });

  it("dsh has no limit on another error or another code", () => {
    for (const limit of [
      error(-32603, "Internal error: turn failed: fetch failed"),
      error(
        -32603,
        'Internal error: turn failed: llm-deepseek: no API key for provider route "deepseek-official"',
      ),
      error(-32603, "Insufficient Balance"),
      error(-32011, "Internal error: turn failed: Insufficient Balance"),
    ]) {
      assert.isTrue(Option.isNone(detect("dsh", limit, none, now)));
    }
  });

  it("Codex waits 30 minutes on the usage limit exceeded error and takes no time from the message", () => {
    const limit = error(-32603, "You've hit your usage limit. Try again at 3:45 PM.", {
      codexErrorInfo: "usageLimitExceeded",
    });
    const hint = Option.some(DateTime.add(now, { hours: 1 }));
    assert.strictEqual(iso(detect("codex", limit, hint, now)), minutesLater(now, 30));
  });

  it("Codex has no limit on another error info, another code or no data", () => {
    for (const limit of [
      error(-32603, "Usage limit", { codexErrorInfo: "serverOverloaded" }),
      error(-32603, "Usage limit exceeded"),
      error(-32011, "Usage limit", { codexErrorInfo: "usageLimitExceeded" }),
      error(-32603, "Usage limit", rateLimit),
    ]) {
      assert.isTrue(Option.isNone(detect("codex", limit, none, now)));
    }
  });

  it("a reset time that just passed gives the wait with no time, and a later one moves to the next day", () => {
    const limit = error(-32603, "Your limit resets 10am", rateLimit);
    const justPassed = DateTime.add(now, { seconds: 30 });
    assert.strictEqual(
      iso(detect("claude-code", limit, none, justPassed)),
      DateTime.formatIso(DateTime.addDuration(justPassed, noTimeWait)),
    );
    assert.strictEqual(
      iso(detect("claude-code", limit, none, DateTime.add(now, { hours: 3 }))),
      "2026-09-29T10:00:00.000Z",
    );
  });

  it("a reset time with a time zone is in that time zone", () => {
    const text = "You've hit your session limit · resets 5:10pm (Europe/Warsaw)";
    assert.strictEqual(iso(resetsAt(text, at("2026-10-08T09:00:00Z"))), "2026-10-08T15:10:00.000Z");
    assert.strictEqual(iso(resetsAt(text, at("2026-10-08T16:00:00Z"))), "2026-10-09T15:10:00.000Z");
    assert.strictEqual(iso(resetsAt(text, at("2026-10-08T22:30:00Z"))), "2026-10-09T15:10:00.000Z");
    assert.strictEqual(
      iso(resetsAt("resets 1:30am (Europe/Warsaw)", at("2026-10-08T22:30:00Z"))),
      "2026-10-08T23:30:00.000Z",
    );
  });

  it("a reset time with no known time zone is in UTC", () => {
    const start = at("2026-10-08T09:00:00Z");
    for (const text of [
      "resets 5:10pm",
      "resets 5:10pm (Mars/Olympus)",
      "resets 5:10pm (Europe/Warsaw",
    ]) {
      assert.strictEqual(iso(resetsAt(text, start)), "2026-10-08T17:10:00.000Z");
    }
  });
});

describe("the messages of a pause", () => {
  const until = at("2026-10-08T15:10:00Z");
  const chat = { organization: "owner", repository: "owner/shop", workstream: 12 };
  const session = (changes: Partial<Parameters<typeof pauseText>[1]>) => ({
    hasChat: false,
    chat,
    subject: "Researcher of #41",
    account: "",
    moves: false,
    ...changes,
  });

  it("the usage limit message has the same form for each Harness", () => {
    for (const harness of ["claude-code", "antigravity", "devin", "dsh", "codex"]) {
      assert.strictEqual(
        pauseText(harness, session({ hasChat: true }), until, "usageLimit"),
        `${harness} reached a usage limit. Mobius sends the prompt again at 2026-10-08 15:10 UTC.`,
      );
    }
  });

  it("the usage limit message of a session with no chat names the session", () => {
    assert.strictEqual(
      pauseText("antigravity", session({}), until, "usageLimit"),
      "The Researcher of #41 reached a usage limit of antigravity. Mobius sends the prompt again at 2026-10-08 15:10 UTC.",
    );
    assert.strictEqual(
      pauseText("antigravity", session({ moves: true }), until, "usageLimit"),
      "The Researcher of #41 reached a usage limit of antigravity. The task continues on another Harness. antigravity has a pause until 2026-10-08 15:10 UTC.",
    );
  });

  it("the subscription message promises a resend only for a session that waits", () => {
    const resend = pauseText(
      "claude-code",
      session({ hasChat: true, account: "a@b" }),
      until,
      "subscriptionError",
    );
    assert.include(resend, "The account is: a@b.");
    assert.include(resend, "Mobius sends the prompt again at 2026-10-08 15:10 UTC.");
    const notice = pauseText("claude-code", session({ hasChat: true }), until, "accountNotice");
    assert.include(notice, "The next prompt waits until 2026-10-08 15:10 UTC.");
    const moved = pauseText("claude-code", session({ moves: true }), until, "subscriptionError");
    assert.include(moved, "The next prompt waits until");
  });
});
