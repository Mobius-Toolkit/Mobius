import { DateTime, Duration, Option, Schema } from "effect";
import type { PauseError, PauseSession } from "../api/Pauses.ts";

// The pause after a usage limit with no reset time.
export const noTimeWait = Duration.minutes(30);

// How long after a reset time in the text of a usage limit the reset time still counts as now.
const resetTolerance = Duration.minutes(5);

const dshTurnFailed = "Internal error: turn failed: ";

const dshLimit = new RegExp(
  String.raw`\binsufficient[\s_-]+(quota|balance|credits?)\b` +
    String.raw`|\b(quota|usage[\s_-]+limit)[\s_-]+(exceeded|exhausted|reached)\b` +
    String.raw`|\bexceed(ed|s)?[\s_-]+((your|the)[\s_-]+)?(current[\s_-]+)?quota\b` +
    String.raw`|\b(balance|credits?)[\s_-]+(exhausted|depleted)\b` +
    String.raw`|\bout[\s_-]+of[\s_-]+(credits?|budget)\b` +
    "|rate limit|request failed \\(402\\)|request failed \\(429\\)",
  "i",
);

// The fields of the data of an ACP error that tell a usage limit.
const LimitData = Schema.Struct({
  errorKind: Schema.optional(Schema.String),
  retryAfterSeconds: Schema.optional(Schema.Int),
  codexErrorInfo: Schema.optional(Schema.String),
});

const readLimitData = Schema.decodeUnknownOption(Schema.fromJsonString(LimitData));

const uint8 = (text: string) => {
  const value = /^[0-9]+$/.test(text) ? Number(text) : Number.NaN;
  return value <= 255 ? Option.some(value) : Option.none();
};

const anyInteger = (text: string) =>
  /^[+-]?[0-9]+$/.test(text) ? Option.some(Number(text)) : Option.none();

const units: Readonly<Record<string, Duration.Duration>> = {
  day: Duration.days(1),
  days: Duration.days(1),
  hour: Duration.hours(1),
  hours: Duration.hours(1),
  minute: Duration.minutes(1),
  minutes: Duration.minutes(1),
  second: Duration.seconds(1),
  seconds: Duration.seconds(1),
};

// resetIn reads "reset in 2 days, 3 hours" in text, and gives now plus that time.
export const resetIn = (text: string, now: DateTime.Utc): Option.Option<DateTime.Utc> => {
  const index = text.indexOf("reset in ");
  if (index < 0) {
    return Option.none();
  }
  const words = text
    .slice(index + "reset in ".length)
    .split(/[\s,]+/)
    .filter((word) => word !== "");
  let wait = 0;
  for (let i = 0; i + 1 < words.length; i += 1) {
    const count = anyInteger(words[i] ?? "");
    if (Option.isNone(count)) {
      continue;
    }
    const unit = units[(words[i + 1] ?? "").replace(/[^\p{L}]+$/u, "")];
    wait += count.value * (unit === undefined ? 0 : Duration.toMillis(unit));
  }
  return wait <= 0 ? Option.none() : Option.some(DateTime.add(now, { milliseconds: wait }));
};

// resetsAt reads "resets 3pm" or "resets 17:30" in text, and gives the next such time. The clock time is in the time zone
// that follows it in parentheses, for example "resets 5:10pm (Europe/Warsaw)". It is in UTC when the text has no time
// zone or the time zone is not known. A time that has just passed gives none too.
export const resetsAt = (text: string, now: DateTime.Utc): Option.Option<DateTime.Utc> => {
  const index = text.indexOf("resets ");
  if (index < 0) {
    return Option.none();
  }
  let rest = text.slice(index + "resets ".length);
  let zoneName = "UTC";
  const end = rest.search(/[^A-Za-z0-9:]/);
  if (end >= 0) {
    const named = /^ \(([^)]*)\)/.exec(rest.slice(end));
    if (named?.[1] !== undefined && Option.isSome(DateTime.zoneMakeNamed(named[1]))) {
      zoneName = named[1];
    }
    rest = rest.slice(0, end);
  }
  let clock = rest.toLowerCase();
  const pm = clock.endsWith("pm");
  const am = clock.endsWith("am");
  if (pm || am) {
    clock = clock.slice(0, -2);
  }
  const colon = clock.indexOf(":");
  const hourText = colon < 0 ? clock : clock.slice(0, colon);
  const minuteText = colon < 0 ? undefined : clock.slice(colon + 1);
  const parsedHour = uint8(hourText);
  const parsedMinute = minuteText === undefined ? Option.some(0) : uint8(minuteText);
  if (Option.isNone(parsedHour) || Option.isNone(parsedMinute)) {
    return Option.none();
  }
  let hour = parsedHour.value;
  const minute = parsedMinute.value;
  if (pm && hour < 12) {
    hour += 12;
  } else if (am && hour === 12) {
    hour = 0;
  }
  if (hour > 23 || minute > 59) {
    return Option.none();
  }
  const zone = DateTime.zoneMakeNamed(zoneName);
  if (Option.isNone(zone)) {
    return Option.none();
  }
  const local = DateTime.toParts(DateTime.setZone(now, zone.value));
  const today = DateTime.makeZoned(
    {
      year: local.year,
      month: local.month,
      day: local.day,
      hour,
      minute,
      second: 0,
      millisecond: 0,
    },
    { timeZone: zone.value, adjustForTimeZone: true },
  );
  if (Option.isNone(today)) {
    return Option.none();
  }
  if (DateTime.isGreaterThan(today.value, now)) {
    return Option.some(DateTime.toUtc(today.value));
  }
  const passed = DateTime.toEpochMillis(now) - DateTime.toEpochMillis(today.value);
  if (passed <= Duration.toMillis(resetTolerance)) {
    return Option.none();
  }
  return Option.some(DateTime.toUtc(DateTime.add(today.value, { days: 1 })));
};

// detect gives the end of the pause when error of a prompt of harness is a usage limit. hint is the last reset time of the
// usage updates of the session.
export const detect = (
  harness: string,
  error: typeof PauseError.Type,
  hint: Option.Option<DateTime.Utc>,
  now: DateTime.Utc,
): Option.Option<DateTime.Utc> => {
  const hasData = error.data !== null && error.data !== "" && error.data !== "null";
  const text = hasData ? `${error.message} ${error.data}` : error.message;
  const data: typeof LimitData.Type = hasData
    ? Option.getOrElse(readLimitData(error.data), () => ({}))
    : {};
  let reset: Option.Option<DateTime.Utc> = Option.none();
  switch (harness) {
    case "claude-code":
      if (data.errorKind !== "rate_limit") {
        return Option.none();
      }
      reset = Option.orElse(hint, () => resetsAt(text, now));
      break;
    case "antigravity": {
      const start = text.indexOf("Usage Limit Reached");
      if (start < 0) {
        return Option.none();
      }
      reset = resetIn(text.slice(start), now);
      break;
    }
    case "devin":
      if (error.code !== -32011) {
        return Option.none();
      }
      if (data.retryAfterSeconds !== undefined) {
        reset = Option.some(DateTime.add(now, { seconds: data.retryAfterSeconds }));
      }
      break;
    case "dsh":
      if (
        error.code !== -32603 ||
        !error.message.startsWith(dshTurnFailed) ||
        !dshLimit.test(error.message.slice(dshTurnFailed.length))
      ) {
        return Option.none();
      }
      break;
    case "codex":
      if (error.code !== -32603 || data.codexErrorInfo !== "usageLimitExceeded") {
        return Option.none();
      }
      break;
  }
  return Option.some(Option.getOrElse(reset, () => DateTime.addDuration(now, noTimeWait)));
};

const pad = (value: number) => String(value).padStart(2, "0");

export const formatUntil = (until: DateTime.Utc) => {
  const parts = DateTime.toPartsUtc(until);
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)} ${pad(parts.hour)}:${pad(parts.minute)} UTC`;
};

export type PauseCause = "usageLimit" | "subscriptionError" | "accountNotice";

export const reasonOf = (cause: PauseCause) => (cause === "usageLimit" ? "" : "subscription");

// The message of a usage limit of harness with the end of the pause until. It has the same form for each Harness.
const limitText = (harness: string, until: DateTime.Utc) =>
  `${harness} reached a usage limit. Mobius sends the prompt again at ${formatUntil(until)}.`;

// account is the account that Claude Code uses, or an empty text when it is not known. With resend, Mobius sends the
// prompt of the turn again. Without it, the next prompt waits.
const subscriptionText = (until: DateTime.Utc, account: string, resend: boolean) => {
  const named = account === "" ? "" : ` The account is: ${account}.`;
  const next = resend ? "Mobius sends the prompt again at" : "The next prompt waits until";
  return `Claude Code cannot use the Claude subscription.${named} The Owner must pay or renew at https://claude.ai/settings/billing. ${next} ${formatUntil(until)}.`;
};

// The Lead and the Coordinator get a message that does not name the session. A session with no own chat gets a message that
// names it, because its Workstream chat has no other sign of it. The message promises a resend only when the session waits
// for the end of the pause.
export const pauseText = (
  harness: string,
  session: typeof PauseSession.Type,
  until: DateTime.Utc,
  cause: PauseCause,
) => {
  if (session.hasChat) {
    return cause === "usageLimit"
      ? limitText(harness, until)
      : subscriptionText(until, session.account, cause === "subscriptionError");
  }
  if (cause === "usageLimit") {
    const text = `The ${session.subject} reached a usage limit of ${harness}.`;
    return session.moves
      ? `${text} The task continues on another Harness. ${harness} has a pause until ${formatUntil(until)}.`
      : `${text} Mobius sends the prompt again at ${formatUntil(until)}.`;
  }
  return subscriptionText(until, session.account, cause === "subscriptionError" && !session.moves);
};
