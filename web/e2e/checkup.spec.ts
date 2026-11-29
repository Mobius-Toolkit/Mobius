import { expect, type Page, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.goto("/github");
  await page.getByLabel("Access password").fill("correct horse");
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page.getByLabel("Access password")).toBeHidden();
});

const tool = {
  name: "git",
  harness: "",
  path: "/usr/bin/git",
  status: "",
  version: "git version 2.50.0",
  newest: "",
  outdated: false,
  package: "",
  autoUpgrade: false,
  required: true,
};
const permission = { name: "issues", level: "write", status: "present", url: "" } as const;
const label = { name: "mobius:ready", color: "0e8a16", found: "", status: "present" } as const;
const healthy = {
  labelFix: "none",
  permissions: [permission],
  permissionsError: "",
  repositories: [{ repository: "shop", labels: [label] }],
  issueRepository: "shop",
  issueRepositoryError: "",
  issueRepositorySource: "config",
  maintenanceWorkstream: 7,
  skillRepository: "",
  skillsWorkstreamRepository: "",
  skillsWorkstream: 0,
};

async function routeCheckup(
  page: Page,
  tools: unknown[],
  checkups: Record<string, unknown>,
  holds: Record<string, Promise<unknown>> = {},
) {
  await page.route(
    (url) => url.pathname === "/api/checkup/tools",
    (route) => route.fulfill({ json: { data: tools } }),
  );
  await page.route(
    (url) => url.pathname === "/api/checkup",
    async (route) => {
      const organization = new URL(route.request().url()).searchParams.get("organization") ?? "";
      await holds[organization];
      return route.fulfill({ json: { data: checkups[organization] } });
    },
  );
}

test("the Checkup page shows a needs you badge on each row with a problem", async ({ page }) => {
  const main = page.getByRole("main");
  const row = (name: string, section?: string) =>
    (section ? main.locator("section").filter({ hasText: section }) : main)
      .getByRole("link", { name })
      .first();
  await routeCheckup(
    page,
    [tool, { ...tool, name: "devin", path: "/usr/bin/devin", status: "no-version", version: "" }],
    {
      owner: {
        ...healthy,
        permissions: [permission, { ...permission, name: "checks", status: "missing" }],
      },
      plants: {
        ...healthy,
        repositories: [
          {
            repository: "garden",
            labels: [{ ...label, status: "wrong-case", found: "Mobius:Ready" }],
          },
        ],
      },
    },
  );

  await page.goto("/settings/checkup");

  await expect(row("Tools").getByText("needs you")).toBeVisible();
  await expect(row("App permissions", "owner").getByText("needs you")).toBeVisible();
  await expect(row("Labels", "owner").getByText("needs you")).toBeHidden();
  await expect(row("Labels", "plants").getByText("needs you")).toBeVisible();
  await expect(row("App permissions", "plants").getByText("needs you")).toBeHidden();
});

test("the Checkup page shows an outdated badge and the newest version of an outdated tool", async ({
  page,
}) => {
  const main = page.getByRole("main");
  const outdated = {
    ...tool,
    name: "claude",
    path: "/usr/bin/claude",
    version: "2.1.284 (Claude Code)",
    newest: "2.1.300",
    outdated: true,
  };
  await routeCheckup(page, [tool, outdated], { owner: healthy, plants: healthy });

  await page.goto("/settings/checkup");

  await expect(main.getByRole("link", { name: "Tools" }).getByText("needs you")).toBeVisible();

  await main.getByRole("link", { name: "Tools" }).click();

  await expect(main.getByText("outdated")).toHaveCount(1);
  await expect(main.getByText("2.1.284 (Claude Code) · newest 2.1.300")).toBeVisible();
  await expect(main.getByText("git version 2.50.0", { exact: true })).toBeVisible();
});

test("the Checkup page shows an optional program that is not found with no badge", async ({
  page,
}) => {
  const main = page.getByRole("main");
  const dsh = {
    ...tool,
    name: "dsh",
    path: "",
    version: "",
    status: "not-found",
    required: false,
  };
  await routeCheckup(page, [tool, dsh], { owner: healthy, plants: healthy });

  const loaded = page.waitForResponse((res) => res.url().endsWith("/api/checkup/tools"));
  await page.goto("/settings/checkup");
  await loaded;

  const toolsLink = main.getByRole("link", { name: "Tools" });
  await expect(toolsLink).toHaveAttribute("aria-busy", "false");
  await expect(toolsLink.getByText("needs you")).toBeHidden();

  await toolsLink.click();

  const row = main.getByRole("listitem").filter({ hasText: "dsh" });
  await expect(row.getByText("not found")).toBeVisible();
  await expect(row.locator('[data-variant="destructive"]')).toHaveCount(0);
});

test("the Checkup page shows a required program that is not found with the badge", async ({
  page,
}) => {
  const main = page.getByRole("main");
  const devin = { ...tool, name: "devin", path: "", version: "", status: "not-found" };
  await routeCheckup(page, [tool, devin], { owner: healthy, plants: healthy });

  const loaded = page.waitForResponse((res) => res.url().endsWith("/api/checkup/tools"));
  await page.goto("/settings/checkup");
  await loaded;

  await expect(main.getByRole("link", { name: "Tools" }).getByText("needs you")).toBeVisible();

  await main.getByRole("link", { name: "Tools" }).click();

  const row = main.getByRole("listitem").filter({ hasText: "devin" });
  await expect(row.getByText("not found")).toBeVisible();
  await expect(row.locator('[data-variant="destructive"]')).toHaveCount(1);
});

test("the Checkup page shows a needs you badge on Workstreams when the issue repository has no maintenance Workstream", async ({
  page,
}) => {
  const main = page.getByRole("main");
  const row = (section: string) =>
    main.locator("section").filter({ hasText: section }).getByRole("link", { name: "Workstreams" });
  await routeCheckup(page, [tool], {
    owner: healthy,
    plants: { ...healthy, issueRepository: "garden", maintenanceWorkstream: 0 },
  });

  await page.goto("/settings/checkup");

  await expect(row("plants").getByText("needs you")).toBeVisible();
  await expect(row("owner").getByText("needs you")).toBeHidden();
});

test("the Checkup page shows a needs you badge on Workstreams when the skill repository has no Skills Workstream", async ({
  page,
}) => {
  const main = page.getByRole("main");
  const row = (section: string) =>
    main.locator("section").filter({ hasText: section }).getByRole("link", { name: "Workstreams" });
  await routeCheckup(page, [tool], {
    owner: { ...healthy, skillRepository: "owner/mobius-skills" },
    plants: {
      ...healthy,
      skillRepository: "plants/mobius-skills",
      skillsWorkstreamRepository: "plants/garden",
      skillsWorkstream: 9,
    },
  });

  await page.goto("/settings/checkup");

  await expect(row("owner").getByText("needs you")).toBeVisible();
  await expect(row("plants").getByText("needs you")).toBeHidden();
});

test("the Workstreams page explains the Workstreams, links them and sends the full request of the maintenance Workstream to the Coordinator chat", async ({
  page,
}) => {
  const main = page.getByRole("main");
  await routeCheckup(page, [tool], {
    owner: healthy,
    plants: {
      ...healthy,
      issueRepository: "plants/garden",
      maintenanceWorkstream: 0,
      skillRepository: "plants/mobius-skills",
      skillsWorkstreamRepository: "plants/garden",
      skillsWorkstream: 9,
    },
  });
  await page.route(
    (url) => url.pathname === "/api/chat/messages",
    (route) => route.fulfill({ status: 204 }),
  );

  await page.goto("/settings/checkup");
  await main
    .locator("section")
    .filter({ hasText: "plants" })
    .getByRole("link", { name: "Workstreams" })
    .click();

  await expect(page).toHaveURL("/settings/checkup/plants/workstreams");
  await expect(
    main.getByText(
      "The maintenance Workstream gets each task issue that Mobius creates and the CI failures of the default branch of each repository of the organization. The Skills Workstream gets the skill proposals of the agents. Create opens the chat with a draft for your approval.",
    ),
  ).toBeVisible();
  const link = main
    .locator("section")
    .filter({ hasText: "plants/garden" })
    .getByRole("link", { name: "Skills Workstream #9" });
  await expect(link).toHaveAttribute("href", "/workstreams/plants/garden/9");
  await expect(main.getByRole("button", { name: "Create" })).toHaveCount(1);

  const request = page.waitForRequest((req) => req.url().endsWith("/api/chat/messages"));
  await main
    .locator("section")
    .filter({ hasText: "plants/garden" })
    .getByRole("button", { name: "Create" })
    .click();

  const body = (await request).postData() ?? "";
  const text = body.replaceAll("\r\n", "\n");
  expect(text).toContain(
    "Create the maintenance Workstream for plants/garden, with the labels `mobius:maintenance` and `mobius:evergreen`.\n\nUse this Brief:\n\n**Goal**\nKeep the default branch of each repository of the organization healthy, so that the work of the other Workstreams can merge. This Workstream has no end.\n\n**Scope**\n- Each task issue that Mobius creates for a repository of the organization.\n- Failures of the CI on the default branch of each repository, and flaky tests.\n- The development tools, the scripts, the project setup, and the CI configuration.\n- Small defects of the applications that no open Workstream covers.\n- When the cause of a failure is outside the repository, close the issue with the cause in a comment.\n\n**Limits**\n- Do not add a feature or change a user flow.\n- Do not take work that belongs to another open Workstream.",
  );
  expect(body).toContain('name="organization"\r\n\r\nplants\r\n');
  expect(body).toContain('name="repository"\r\n\r\n\r\n');
  await expect(page).toHaveURL("/chat");
});

test("the Workstreams page links the maintenance Workstream and sends the full request of the Skills Workstream to the Coordinator chat", async ({
  page,
}) => {
  const main = page.getByRole("main");
  await routeCheckup(page, [tool], {
    plants: {
      ...healthy,
      issueRepository: "plants/garden",
      maintenanceWorkstream: 9,
      skillRepository: "plants/mobius-skills",
    },
  });
  await page.route(
    (url) => url.pathname === "/api/chat/messages",
    (route) => route.fulfill({ status: 204 }),
  );

  await page.goto("/settings/checkup/plants/workstreams");

  const link = main
    .locator("section")
    .filter({ hasText: "plants/garden" })
    .getByRole("link", { name: "Maintenance Workstream #9" });
  await expect(link).toHaveAttribute("href", "/workstreams/plants/garden/9");
  await expect(main.getByRole("button", { name: "Create" })).toHaveCount(1);

  const request = page.waitForRequest((req) => req.url().endsWith("/api/chat/messages"));
  await main
    .locator("section")
    .filter({ hasText: "plants/garden" })
    .getByRole("button", { name: "Create" })
    .click();

  const body = (await request).postData() ?? "";
  const text = body.replaceAll("\r\n", "\n");
  expect(text).toContain(
    "Create the Skills Workstream in plants/garden, with the labels `mobius:skills` and `mobius:evergreen`. It gets the proposals of `propose_skill` for plants/mobius-skills.\n\nUse this Brief:\n\n**Goal**\nKeep the skills of the agents in plants/mobius-skills correct and current. This Workstream has no end.\n\n**Scope**\n- Each skill proposal that an agent sends with `propose_skill`.\n- The task issues and the pull requests that add or change a skill are in plants/mobius-skills.\n\n**Limits**\n- Change only plants/mobius-skills.\n- Do not add a skill that the Owner did not approve.",
  );
  await expect(page).toHaveURL("/chat");
});

test("the Workstreams page shows the error of the issue repository with the picker row and no Create button", async ({
  page,
}) => {
  const main = page.getByRole("main");
  const error =
    'Mobius needs the issue repository of plants. Select it on the Checkup page "Workstreams", or set organizations.plants.issue_repository in config.toml.';
  await routeCheckup(page, [tool], {
    plants: {
      ...healthy,
      issueRepository: "",
      issueRepositoryError: error,
      issueRepositorySource: "none",
      maintenanceWorkstream: 0,
    },
  });

  await page.goto("/settings/checkup/plants/workstreams");

  await expect(main.getByText(error)).toBeVisible();
  await expect(
    main.getByRole("button", { name: "Issue repository None", exact: true }),
  ).toBeVisible();
  await expect(main.getByText("Maintenance Workstream", { exact: true })).toBeHidden();
  await expect(main.getByRole("button", { name: "Create" })).toHaveCount(0);
});

test("the Workstreams page links an existing Skills Workstream while the organization has no issue repository", async ({
  page,
}) => {
  const main = page.getByRole("main");
  await routeCheckup(page, [tool], {
    plants: {
      ...healthy,
      issueRepository: "",
      issueRepositoryError:
        'Mobius needs the issue repository of plants. Select it on the Checkup page "Workstreams", or set organizations.plants.issue_repository in config.toml.',
      issueRepositorySource: "none",
      maintenanceWorkstream: 0,
      skillRepository: "plants/mobius-skills",
      skillsWorkstreamRepository: "plants/garden",
      skillsWorkstream: 9,
    },
  });

  await page.goto("/settings/checkup/plants/workstreams");

  const link = main.getByRole("link", { name: "Skills Workstream plants/garden#9" });
  await expect(link).toHaveAttribute("href", "/workstreams/plants/garden/9");
  await expect(
    main.getByRole("button", { name: "Issue repository None", exact: true }),
  ).toBeVisible();
  await expect(main.getByRole("button", { name: "Create" })).toHaveCount(0);
});

test("the Workstreams page shows the issue repository of the config file with no picker", async ({
  page,
}) => {
  const main = page.getByRole("main");

  await page.goto("/settings/checkup/plants/workstreams");

  const row = main.getByRole("listitem").filter({ hasText: "Issue repository" });
  await expect(row).toContainText("plants/garden");
  await expect(row.getByRole("button")).toHaveCount(0);
  await expect(row.locator("svg")).toHaveCount(0);

  await row.click();

  await expect(page.getByRole("dialog")).toBeHidden();
});

test("the Workstreams page tells the Owner to create the skill repository and shows no Create button for the Skills Workstream", async ({
  page,
}) => {
  const main = page.getByRole("main");
  await routeCheckup(page, [tool], {
    plants: { ...healthy, maintenanceWorkstream: 9, skillRepository: "" },
  });

  await page.goto("/settings/checkup/plants/workstreams");

  const row = main.getByRole("listitem").filter({ hasText: "Skills Workstream" });
  await expect(
    row.getByText("Create plants/mobius-skills and give the Mobius App access to it."),
  ).toBeVisible();
  const link = row.getByRole("link", { name: "Open GitHub" });
  await expect(link).toHaveAttribute(
    "href",
    "https://github.com/new?owner=plants&name=mobius-skills",
  );
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", "noreferrer");
  await expect(row.getByRole("button")).toHaveCount(0);
});

test("the Owner selects the issue repository of an organization with two repositories and no config key, and then creates the Workstreams", async ({
  page,
}) => {
  const main = page.getByRole("main");
  // The name sorts after "plants", so the first organization of the other specs does not change while this test runs.
  const organization = "weeds";
  await page.request.post(`/e2e/repositories/${organization}/bed`);
  await page.request.post(`/e2e/repositories/${organization}/shed`);
  try {
    await expect
      .poll(
        () =>
          page.evaluate(async (name) => {
            const res = await fetch(`/api/checkup?organization=${name}`);
            const body = (await res.json()) as { data?: { repositories: unknown[] } };
            return body.data?.repositories.length;
          }, organization),
        { timeout: 20_000 },
      )
      .toBe(2);

    await page.goto(`/settings/checkup/${organization}/workstreams`);

    const row = main.getByRole("button", { name: "Issue repository None", exact: true });
    await expect(row).toBeVisible();
    await expect(main.getByRole("button", { name: "Create" })).toHaveCount(0);

    await row.click();

    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("radio")).toHaveCount(2);
    await expect(dialog.getByRole("radio", { checked: true })).toHaveCount(0);

    await dialog.getByRole("radio", { name: `${organization}/shed` }).click();

    await expect(dialog.getByRole("radio", { name: `${organization}/shed` })).toBeChecked();

    const saved = page.waitForResponse(
      (res) =>
        res.url().endsWith("/api/checkup/issue-repository") && res.request().method() === "PUT",
    );
    await dialog.getByRole("button", { name: "Save" }).click();

    expect((await saved).status()).toBe(200);
    await expect(dialog).toBeHidden();
    await expect(
      main.getByRole("button", { name: `Issue repository ${organization}/shed`, exact: true }),
    ).toBeVisible();
    await expect(main.getByRole("button", { name: "Create" })).toHaveCount(1);
    await expect(
      main.getByRole("listitem").filter({ hasText: "Maintenance Workstream" }),
    ).toBeVisible();
  } finally {
    await page.request.delete(`/e2e/repositories/${organization}/bed`);
    await page.request.delete(`/e2e/repositories/${organization}/shed`);
  }
});

test("a refusal of the issue repository stays in the picker", async ({ page }) => {
  const main = page.getByRole("main");
  await routeCheckup(page, [tool], {
    plants: {
      ...healthy,
      issueRepository: "plants/garden",
      issueRepositorySource: "default",
      repositories: [
        { repository: "plants/garden", labels: [label] },
        { repository: "plants/shed", labels: [label] },
      ],
    },
  });
  await page.route(
    (url) => url.pathname === "/api/checkup/issue-repository",
    (route) =>
      route.fulfill({ status: 422, json: { error: "The Mobius App does not see plants/shed." } }),
  );

  await page.goto("/settings/checkup/plants/workstreams");
  await main.getByRole("button", { name: "Issue repository plants/garden", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("radio", { name: "plants/garden" })).toBeChecked();
  await dialog.getByRole("radio", { name: "plants/shed" }).click();
  await dialog.getByRole("button", { name: "Save" }).click();

  await expect(dialog.getByText("The Mobius App does not see plants/shed.")).toBeVisible();
  await expect(dialog.getByRole("radio", { name: "plants/shed" })).toBeChecked();
  await expect(dialog.getByRole("button", { name: "Save" })).toBeEnabled();
});

test("the Checkup page shows no badge on a row with no problem", async ({ page }) => {
  const main = page.getByRole("main");
  const loaded = Promise.all(
    ["/api/checkup/tools", "/api/checkup?organization=owner"].map((path) =>
      page.waitForResponse((res) => res.url().endsWith(path)),
    ),
  );
  await routeCheckup(
    page,
    [tool],
    {
      owner: healthy,
      plants: {
        ...healthy,
        repositories: [
          {
            repository: "garden",
            labels: [{ ...label, status: "wrong-case", found: "Mobius:Ready" }],
          },
        ],
      },
    },
    { plants: loaded },
  );

  await page.goto("/settings/checkup");

  await expect(
    main
      .locator("section")
      .filter({ hasText: "plants" })
      .getByRole("link", { name: "Labels" })
      .getByText("needs you"),
  ).toBeVisible();
  await expect(main.getByText("needs you")).toHaveCount(1);
});

test("the Checkup page shows no badge when a request fails", async ({ page }) => {
  const main = page.getByRole("main");
  await page.route(
    (url) => url.pathname.startsWith("/api/checkup"),
    (route) => route.fulfill({ status: 500, json: { error: "The server failed." } }),
  );

  await page.goto("/settings/checkup");

  await expect(main.getByRole("link", { name: "Tools" })).toBeVisible();
  await expect(main.getByText("needs you")).toBeHidden();
  await main.getByRole("link", { name: "Tools" }).click();
  await expect(page).toHaveURL("/settings/checkup/tools");
});

test("the Tools page upgrades an outdated package and shows the new version and the notice", async ({
  page,
}) => {
  const main = page.getByRole("main");
  const outdated = {
    ...tool,
    name: "dsh",
    path: "/usr/local/bin/dsh",
    version: "0.2.1-rc.4",
    newest: "0.2.1-rc.5",
    outdated: true,
    package: "@deepseek-ai/dsh",
    autoUpgrade: false,
  };
  const upgraded = { ...outdated, version: "0.2.1-rc.5", outdated: false };
  await page.route(
    (url) => url.pathname === "/api/checkup/tools/upgrade",
    (route) =>
      route.fulfill({
        json: { data: [upgraded], record: "You upgraded dsh to 0.2.1-rc.5." },
      }),
  );
  await routeCheckup(page, [outdated], { owner: healthy, plants: healthy });

  await page.goto("/settings/checkup/tools");
  await main.getByRole("button", { name: /dsh/ }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Installed: 0.2.1-rc.4")).toBeVisible();
  await expect(dialog.getByText("Newest: 0.2.1-rc.5")).toBeVisible();

  await dialog.getByRole("button", { name: "Upgrade" }).click();

  await expect(dialog.getByText("Installed: 0.2.1-rc.5")).toBeVisible();
  await expect(page.locator("main").getByText("0.2.1-rc.5", { exact: true })).toBeVisible();
  await expect(page.getByText("You upgraded dsh to 0.2.1-rc.5.")).toBeVisible();
});

test("a failed upgrade shows the npm error and keeps the old version", async ({ page }) => {
  const main = page.getByRole("main");
  const outdated = {
    ...tool,
    name: "dsh",
    path: "/usr/local/bin/dsh",
    version: "0.2.1-rc.4",
    newest: "0.2.1-rc.5",
    outdated: true,
    package: "@deepseek-ai/dsh",
    autoUpgrade: false,
  };
  const npmError = [
    "npm ERR! code EACCES",
    "npm ERR! syscall mkdir",
    "npm ERR! path /usr/local/lib/node_modules/@deepseek-ai",
    ...Array.from({ length: 30 }, (_, index) => `npm ERR! at line ${index + 1} of the log`),
  ].join("\n");
  await page.route(
    (url) => url.pathname === "/api/checkup/tools/upgrade",
    (route) => route.fulfill({ status: 409, json: { error: npmError } }),
  );
  await routeCheckup(page, [outdated], { owner: healthy, plants: healthy });

  await page.goto("/settings/checkup/tools");
  await main.getByRole("button", { name: /dsh/ }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Upgrade" }).click();

  await expect(dialog.getByText("npm ERR! code EACCES")).toBeVisible();
  await expect(dialog.getByText("Installed: 0.2.1-rc.4")).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "dsh" })).toBeInViewport();
  await expect(dialog.getByRole("button", { name: "Upgrade" })).toBeInViewport();
  await expect(page.locator("main").getByText("0.2.1-rc.4 · newest 0.2.1-rc.5")).toBeVisible();
});

test("the Tools page turns the Auto-upgrade of a package on and off and shows the notice", async ({
  page,
}) => {
  const main = page.getByRole("main");
  const outdated = {
    ...tool,
    name: "dsh",
    path: "/usr/local/bin/dsh",
    version: "0.2.1-rc.4",
    newest: "0.2.1-rc.5",
    outdated: true,
    package: "@deepseek-ai/dsh",
    autoUpgrade: false,
  };
  const sent: boolean[] = [];
  await page.route(
    (url) => url.pathname === "/api/checkup/tools/auto-upgrade",
    (route) => {
      const body = JSON.parse(route.request().postData() ?? "{}") as { on: boolean };
      sent.push(body.on);
      return route.fulfill({
        json: {
          data: [{ ...outdated, autoUpgrade: body.on }],
          record: `You turned Auto-upgrade of dsh ${body.on ? "on" : "off"}.`,
        },
      });
    },
  );
  await routeCheckup(page, [outdated], { owner: healthy, plants: healthy });

  await page.goto("/settings/checkup/tools");
  await main.getByRole("button", { name: /dsh/ }).click();
  const dialog = page.getByRole("dialog");
  const auto = dialog.getByRole("switch", { name: "Auto-upgrade" });
  await expect(auto).not.toBeChecked();

  await auto.click();

  await expect(page.getByText("You turned Auto-upgrade of dsh on.")).toBeVisible();
  await expect(auto).toBeChecked();

  await auto.click();

  await expect(page.getByText("You turned Auto-upgrade of dsh off.")).toBeVisible();
  await expect(auto).not.toBeChecked();
  expect(sent).toEqual([true, false]);
});

test("the Tools page shows the pause badge on the rows of the paused Harnesses only", async ({
  page,
}) => {
  const main = page.getByRole("main");
  await page.goto("/settings/checkup/tools");

  const antigravity = main.getByRole("listitem").filter({ hasText: "agy_acp_server" });
  await expect(antigravity).toBeVisible();
  await expect(antigravity.getByText(/^paused until Sep 28, 12:00\sPM$/)).toBeVisible();
  const dsh = main.getByRole("listitem").filter({ hasText: "dsh" });
  await expect(dsh.getByText(/^paused until Sep 29, 08:30\sAM$/)).toBeVisible();
  await expect(main.getByRole("listitem").filter({ hasText: "git" })).toBeVisible();
  await expect(main.getByText(/paused until/)).toHaveCount(2);
});

test("the Tools page shows the pause badge for a Harness that no role uses, with no needs you", async ({
  page,
}) => {
  const main = page.getByRole("main");
  const dsh = {
    ...tool,
    name: "dsh",
    harness: "dsh",
    path: "/usr/bin/dsh",
    version: "0.2.1",
    required: false,
  };
  await routeCheckup(page, [{ ...tool, harness: "" }, dsh], { owner: healthy, plants: healthy });
  await page.route("**/api/pauses", (route) =>
    route.fulfill({
      json: {
        data: [{ harness: "dsh", users: [], pausedUntil: "2026-09-29T08:30:00Z", reason: "" }],
      },
    }),
  );
  await page.route("**/api/events", (route) =>
    route.fulfill({ contentType: "text/event-stream", body: "" }),
  );

  const loaded = page.waitForResponse((res) => res.url().endsWith("/api/checkup/tools"));
  await page.goto("/settings/checkup");
  await loaded;

  const toolsLink = main.getByRole("link", { name: "Tools" });
  await expect(toolsLink).toHaveAttribute("aria-busy", "false");
  await expect(toolsLink.getByText("needs you")).toBeHidden();

  await toolsLink.click();

  const row = main.getByRole("listitem").filter({ hasText: "dsh" });
  await expect(row.getByText(/^paused until Sep 29, 08:30\sAM$/)).toBeVisible();
  await expect(main.getByRole("listitem").filter({ hasText: "git" })).toBeVisible();
  await expect(main.getByText(/paused until/)).toHaveCount(1);
  await expect(row.locator('[data-variant="destructive"]')).toHaveCount(0);
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("the Tools page wraps a long version and does not overflow", async ({ page }) => {
    const version =
      "devin 3000.11.3 (9c803229faa4) a long version line that wraps on a phone screen of 390 pixels";
    await routeCheckup(page, [{ ...tool, name: "devin", path: "/usr/bin/devin", version }], {});

    await page.goto("/settings/checkup/tools");

    await expect(page.getByRole("main").getByText(version)).toBeVisible();
    expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(
      true,
    );
  });
});
