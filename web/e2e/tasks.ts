import type { Page } from "@playwright/test";

const shop = "https://github.com/owner/shop";

function task(
  number: number,
  state: string,
  stateAt: string,
  title: string,
  extra: Record<string, unknown> = {},
) {
  return {
    repository: "owner/shop",
    number,
    title,
    url: `${shop}/issues/${number}`,
    workstreamRepository: "owner/shop",
    workstream: 12,
    workstreamTitle: "Integrate loyalty plans",
    state,
    stateAt,
    pullRequest: null,
    pullRequestUrl: null,
    fixRounds: 0,
    reviewRounds: 0,
    totalFixRounds: 0,
    totalReviewRounds: 0,
    merging: false,
    mergeRefusal: "",
    mergeQueuePlace: null,
    mergeQueueSize: 0,
    pausedUntil: null,
    wait: "",
    ...extra,
  };
}

function pull(number: number, extra: Record<string, unknown> = {}) {
  return { pullRequest: number, pullRequestUrl: `${shop}/pull/${number}`, ...extra };
}

// The times are before 2026-10-15T12:00:00Z, the time that the screenshots test sets.
export const boardTasks = [
  task(51, "dispatched", "2026-10-15T11:55:00Z", "Add a retry to the order sync"),
  task(52, "queued", "2026-10-15T11:40:00Z", "Show the plan limit on the account page"),
  task(53, "answered", "2026-10-15T11:50:00Z", "Store the plan prices in cents"),
  task(54, "working", "2026-10-15T11:30:00Z", "Let customers change plans", {
    ...pull(44, { fixRounds: 1, reviewRounds: 2, totalFixRounds: 5, totalReviewRounds: 4 }),
  }),
  task(55, "reviewed", "2026-10-15T11:45:00Z", "Send a mail when a plan changes", pull(45)),
  task(56, "checks", "2026-10-15T11:48:00Z", "Add the invoice export", pull(46)),
  task(
    57,
    "approval",
    "2026-10-15T11:20:00Z",
    "Replace the old plan table with a new table for the seat limit and the price of a plan",
    pull(47, { reviewRounds: 1, totalReviewRounds: 1 }),
  ),
  task(
    41,
    "needs_human",
    "2026-10-15T10:00:00Z",
    "Add plan model",
    pull(43, { fixRounds: 3, totalFixRounds: 3 }),
  ),
  task(45, "asked", "2026-10-15T09:00:00Z", "Pick the plan limits"),
  task(42, "stopped", "2026-10-14T18:00:00Z", "Let customers cancel a plan"),
  task(58, "ready_for_review", "2026-10-15T11:10:00Z", "Remind the customer about the renewal", {
    ...pull(48),
    workstream: 14,
    workstreamTitle: "Early renewals",
  }),
  task(59, "ended", "2026-10-15T08:00:00Z", "Round the prices to cents", pull(49)),
  task(60, "ended", "2026-10-15T10:30:00Z", "Fix the plan name in the mail", pull(50)),
  {
    ...task(31, "queued", "2026-10-15T11:00:00Z", "Water the lilies"),
    repository: "plants/garden",
    workstreamRepository: "plants/garden",
    workstream: 20,
    workstreamTitle: "Seasonal prices",
  },
];

export const mergingTask = task(
  61,
  "ready_for_review",
  "2026-10-15T11:35:00Z",
  "Show the renewal date on the invoice",
  {
    ...pull(51),
    merging: true,
  },
);

export const refusedTask = task(
  62,
  "ready_for_review",
  "2026-10-15T11:25:00Z",
  "Add the coupon field to the checkout",
  {
    ...pull(52),
    mergeRefusal: "Required status check is expected.",
  },
);

export const ownerActionTask = task(
  63,
  "owner_action",
  "2026-10-15T11:15:00Z",
  "Deploy the plan page",
  pull(53, { reviewRounds: 1, totalReviewRounds: 1 }),
);

export const pausedTask = task(
  67,
  "working",
  "2026-10-15T11:05:00Z",
  "Show the plan limit in the mail",
  { wait: "paused", pausedUntil: "2026-09-28T12:00:00Z" },
);

export const mergeQueueTask = task(
  64,
  "ready_for_review",
  "2026-10-15T11:20:00Z",
  "Show the plan limit on the invoice",
  {
    ...pull(54),
    mergeQueuePlace: 2,
    mergeQueueSize: 4,
  },
);

export const mergeQueueThirdTask = task(
  65,
  "ready_for_review",
  "2026-10-15T11:30:00Z",
  "Show the plan limit on the receipt",
  {
    ...pull(55),
    mergeQueuePlace: 3,
    mergeQueueSize: 4,
  },
);

export const mergeQueueHeadTask = task(
  66,
  "checks",
  "2026-10-15T11:52:00Z",
  "Show the plan limit on the invoice list",
  {
    ...pull(56),
    mergeQueuePlace: 1,
    mergeQueueSize: 4,
  },
);

export const tasksRoute = "/api/tasks";

export async function routeTasks(page: Page, tasks: unknown[]) {
  await page.route(tasksRoute, (route) => route.fulfill({ json: { data: tasks } }));
}

// The data of a live event inbox: the board reads again and does not use the item.
export const inboxItem = {
  id: 1,
  kind: "question",
  action: null,
  answer: "",
  blockingTodos: [],
  dismissedAt: null,
  issue: 12,
  link: `${shop}/issues/12`,
  mergeRefusal: "",
  merging: false,
  organization: "owner",
  pullRequest: 0,
  pullRequestUrl: "",
  questions: [],
  reason: "",
  reportUrl: "",
  repository: "owner/shop",
  text: "",
  time: "2026-10-15T11:50:00Z",
  title: "Pick the plan limits",
  todo: null,
  withdrawn: false,
  workstream: 12,
  workstreamRepository: "owner/shop",
  mergeQueuePlace: null,
  mergeQueueSize: 0,
};

const closedProjectLine = (
  number: number,
  kind: string,
  depth: number,
  state: string,
  title: string,
) => ({
  blockedBy: [],
  startWait: "",
  merging: false,
  pausedUntil: null,
  wait: "",
  depth,
  implementer: null,
  kind,
  evergreen: false,
  number,
  otherRepository: false,
  repository: "owner/shop",
  state,
  title,
  url: `${shop}/issues/${number}`,
});

export const closedProjectTitle = "Search page";

export async function routeClosedProject(page: Page, url: (url: URL) => boolean) {
  await page.route(url, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.data.push(
      closedProjectLine(60, "project", 0, "open", closedProjectTitle),
      closedProjectLine(61, "task", 1, "closed", "Add the search box"),
      closedProjectLine(62, "task", 1, "closed", "Show the search results"),
    );
    await route.fulfill({ response, json: body });
  });
}
