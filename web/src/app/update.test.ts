import { Option } from "effect";
import { describe, expect, it } from "bun:test";
import { Command as StoryCommand, given, message, model, story } from "foldkit/story";
import { fromString } from "foldkit/url";
import { FetchAgents } from "@/agents/commands";
import { Message as AgentsMessage } from "@/agents/message";
import { Message as SwitchesMessage } from "@/settings/switches/message";
import { Message as ChatMessage } from "@/chat/message";
import { Message as PanelMessage } from "@/panel/message";
import { Message as WorkstreamSetupMessage } from "@/workstreamSetup/message";
import { Message as RecurringMessage } from "@/panel/recurring/message";
import { Message as TasksMessage } from "@/panel/tasks/message";
import { Message as SelectionMessage } from "@/ui/selection";
import {
  CheckUpgrade,
  FetchCIStops,
  FetchNetwork,
  FetchPauses,
  FetchSwitches,
  GoBack,
  LoadApp,
  LoadExternal,
  LoadReleaseChanges,
  Navigate,
  Reload,
  ReplaceUrl,
  SettleScroll,
  StartUpgrade,
  SubmitLogin,
} from "./commands";
import { shownAutopilot } from "./autopilot";
import { Message } from "./message";
import { initialModel, type Model, type Upgrade, type Workstream } from "./model";
import { AppRoute, parseRoute } from "./route";
import { update } from "./update";

const urlOf = (path: string) => {
  const parsed = fromString(`http://localhost:6363${path}`);
  if (Option.isNone(parsed)) {
    throw new Error(`Invalid URL: ${path}`);
  }
  return parsed.value;
};

const createModel = (path = "/chat", overrides: Partial<Model> = {}): Model => {
  const route = parseRoute(urlOf(path));
  return {
    ...initialModel(route),
    organization: "owner",
    apps: Option.some([
      {
        slug: "mobius",
        installUrl: "",
        repositories: ["owner/repo"],
      },
    ]),
    organizations: ["owner", "other-org"],
    ...overrides,
  };
};

const names = (commands: ReadonlyArray<{ name: string }> | undefined) =>
  (commands ?? []).map(({ name }) => name);

describe("router update logic", () => {
  it("transitions to Workstreams route on UrlChanged", () => {
    story(
      update,
      given(createModel("/chat")),
      message(Message.UrlChanged({ url: urlOf("/workstreams") })),
      model((m) => {
        expect(m.route._tag).toBe("Workstreams");
        expect(Option.isSome(m.workstreamsProgram)).toBe(true);
      }),
      StoryCommand.expectHas(SettleScroll),
      StoryCommand.resolve(SettleScroll, Message.CompletedSettleScroll()),
    );
  });

  it("redirects unknown path to /chat with ReplaceUrl", () => {
    story(
      update,
      given(createModel("/chat")),
      message(Message.UrlChanged({ url: urlOf("/unknown/path") })),
      model((m) => {
        expect(m.route._tag).toBe("NotFound");
      }),
      StoryCommand.expectHas(ReplaceUrl),
      StoryCommand.resolve(ReplaceUrl, Message.CompletedReplaceUrl()),
    );
  });

  it("navigates on internal UrlRequested", () => {
    const url = urlOf("/workstreams");
    story(
      update,
      given(createModel("/chat")),
      message(
        Message.UrlRequested({
          request: { _tag: "Internal", url },
        }),
      ),
      StoryCommand.expectHas(Navigate),
      StoryCommand.resolve(Navigate, Message.CompletedNavigate()),
    );
  });

  it("loads external URL on external UrlRequested", () => {
    story(
      update,
      given(createModel("/chat")),
      message(
        Message.UrlRequested({
          request: { _tag: "External", href: "https://github.com" },
        }),
      ),
      StoryCommand.expectHas(LoadExternal),
      StoryCommand.resolve(LoadExternal, Message.CompletedLoadExternal()),
    );
  });

  it("reloads the page on ReloadRequested", () => {
    story(
      update,
      given(createModel("/settings")),
      message(Message.ReloadRequested()),
      StoryCommand.expectExact(Reload()),
      StoryCommand.resolve(Reload, Message.CompletedReload()),
    );
  });

  it("goes back to the page before, or to the parent page when there is none", () => {
    story(
      update,
      given(createModel("/workstreams")),
      message(Message.BackRequested({ parent: "/settings" })),
      StoryCommand.expectExact(GoBack({ parent: "/settings" })),
      StoryCommand.resolve(GoBack, Message.CompletedGoBack()),
    );
  });

  it("opens login sheet on ShowLogin", () => {
    story(
      update,
      given(createModel("/chat", { loginShown: false })),
      message(Message.ShowLogin()),
      model((m) => {
        expect(m.loginShown).toBe(true);
      }),
    );
  });

  it("closes login sheet on HideLogin", () => {
    story(
      update,
      given(createModel("/chat", { loginShown: true })),
      message(Message.HideLogin()),
      model((m) => {
        expect(m.loginShown).toBe(false);
      }),
    );
  });

  it("updates login password on PasswordInputChanged", () => {
    story(
      update,
      given(createModel("/chat")),
      message(Message.PasswordInputChanged({ password: "secret123" })),
      model((m) => {
        expect(m.passwordInput).toBe("secret123");
      }),
    );
  });

  it("submits login and on success hides login, clears password, and loads app", () => {
    story(
      update,
      given(createModel("/chat", { loginShown: true, passwordInput: "secret" })),
      message(Message.SubmitLoginRequested()),
      model((m) => {
        expect(m.loginBusy).toBe(true);
      }),
      StoryCommand.expectHas(SubmitLogin),
      StoryCommand.resolve(SubmitLogin, Message.LoginSucceeded()),
      model((m) => {
        expect(m.loginShown).toBe(false);
        expect(m.loginBusy).toBe(false);
        expect(m.passwordInput).toBe("");
      }),
      StoryCommand.expectHas(LoadApp),
      StoryCommand.resolve(
        LoadApp,
        Message.AppsAndOrganizationsLoaded({ apps: [], organizations: [] }),
      ),
      StoryCommand.resolve(
        CheckUpgrade,
        Message.UpgradeInfoLoaded({ version: null, drain: null, upgrade: null }),
      ),
      StoryCommand.resolve(FetchPauses, Message.PausesChanged({ pauses: [] })),
      StoryCommand.resolve(FetchNetwork, Message.NetworkChanged({ network: { lostAt: null } })),
      StoryCommand.resolve(FetchCIStops, Message.CIStopsChanged({ stops: [] })),
      StoryCommand.resolve(
        FetchSwitches,
        Message.SwitchesChanged({
          switches: { start: true, merge: true, repairs: true, held: [] },
        }),
      ),
    );
  });

  it("shows error on login failure", () => {
    story(
      update,
      given(createModel("/chat", { loginShown: true, passwordInput: "wrong" })),
      message(Message.SubmitLoginRequested()),
      StoryCommand.resolve(SubmitLogin, Message.LoginFailed({ error: "Invalid password" })),
      model((m) => {
        expect(m.loginBusy).toBe(false);
        expect(m.loginError).toBe("Invalid password");
      }),
    );
  });
});

describe("organization menu update logic", () => {
  it.each(["other-org", "owner"])("closes the open menu when %s is selected", (organization) => {
    const { model: next } = update(
      createModel("/chat", { organization: "owner", openMenu: Option.some("organization-side") }),
      Message.SelectOrganization({ organization }),
    );
    expect(next.openMenu).toEqual(Option.none());
  });
});

describe("organization switch update logic", () => {
  it("switches current organization and opens its Coordinator chat", () => {
    const { model: next, commands } = update(
      createModel("/chat", { organization: "owner" }),
      Message.SelectOrganization({ organization: "other-org" }),
    );
    expect(next.organization).toBe("other-org");
    expect(Option.map(next.chat, (chat) => chat.organization)).toEqual(Option.some("other-org"));
    expect(commands).toHaveLength(2);
  });

  it("navigates to /workstreams when switching org away from current workstream", () => {
    const route = AppRoute.WorkstreamChat({ owner: "owner", name: "repo", number: 1, search: {} });
    story(
      update,
      given(createModel("/workstreams/owner/repo/1", { route, organization: "owner" })),
      message(Message.SelectOrganization({ organization: "other-org" })),
      model((m) => {
        expect(m.organization).toBe("other-org");
      }),
      StoryCommand.expectHas(Navigate),
      StoryCommand.resolve(Navigate, Message.CompletedNavigate()),
    );
  });

  it("opens the overview page on the Checkup route", () => {
    const { model: next } = update(
      createModel("/chat"),
      Message.UrlChanged({ url: urlOf("/settings/checkup") }),
    );
    expect(next.route._tag).toBe("Checkup");
    expect(Option.map(next.checkupProgram, (checkup) => checkup.page)).toEqual(
      Option.some("overview"),
    );
  });

  it("loads the agent list when the route changes to Agents", () => {
    story(
      update,
      given(createModel("/settings")),
      message(Message.UrlChanged({ url: urlOf("/agents") })),
      model((m) => {
        expect(m.route._tag).toBe("Agents");
        expect(Option.map(m.agentsProgram, (agents) => agents.request)).toEqual(Option.some(1));
      }),
      StoryCommand.expectHas(FetchAgents({ request: 1 })),
      StoryCommand.resolve(
        FetchAgents,
        AgentsMessage.AgentsLoaded({ request: 1, agents: { groups: [] } }),
      ),
      StoryCommand.resolve(SettleScroll, Message.CompletedSettleScroll()),
    );
  });

  it("keeps the Usage Submodel when the URL repeats its search", () => {
    const opened = update(createModel("/chat"), Message.UrlChanged({ url: urlOf("/usage") }));
    const marked: Model = {
      ...opened.model,
      usageProgram: Option.map(opened.model.usageProgram, (usage) => ({
        ...usage,
        groupSheetOpen: true,
      })),
    };
    const changed = update(marked, Message.UrlChanged({ url: urlOf("/usage") }));
    expect(changed.commands).toHaveLength(1);
    expect(Option.map(changed.model.usageProgram, (usage) => usage.groupSheetOpen)).toEqual(
      Option.some(true),
    );
  });

  it("closes the Tasks sheet after a task reaches the draft", () => {
    story(
      update,
      given(createModel("/workstreams/owner/repo/1", { mobileTasksOpen: true })),
      message(
        Message.GotPanelMessage({
          message: PanelMessage.GotTasksMessage({ message: TasksMessage.AttachedItem() }),
        }),
      ),
      model((m) => {
        expect(m.mobileTasksOpen).toBe(false);
      }),
    );
  });

  it("closes the Tasks sheet after a recurring task reaches the draft", () => {
    story(
      update,
      given(createModel("/workstreams/owner/repo/1", { mobileTasksOpen: true })),
      message(
        Message.GotPanelMessage({
          message: PanelMessage.GotRecurringMessage({ message: RecurringMessage.AttachedItem() }),
        }),
      ),
      model((m) => {
        expect(m.mobileTasksOpen).toBe(false);
      }),
    );
  });

  it("closes the Tasks sheet after a selection of the Brief reaches the draft", () => {
    story(
      update,
      given(createModel("/workstreams/owner/repo/1", { mobileTasksOpen: true })),
      message(
        Message.GotPanelMessage({
          message: PanelMessage.GotSelectionMessage({
            message: SelectionMessage.CompletedAddSelection(),
          }),
        }),
      ),
      model((m) => {
        expect(m.mobileTasksOpen).toBe(false);
      }),
    );
  });

  it("closes the Brief sheet after a selection of the Brief reaches the draft", () => {
    story(
      update,
      given(createModel("/workstreams/owner/repo/1", { briefOpen: true })),
      message(
        Message.GotPanelMessage({
          message: PanelMessage.GotSelectionMessage({
            message: SelectionMessage.CompletedAddSelection(),
          }),
        }),
      ),
      model((m) => {
        expect(m.briefOpen).toBe(false);
      }),
    );
  });

  it("closes the Brief sheet on Escape", () => {
    story(
      update,
      given(createModel("/workstreams/owner/repo/1", { briefOpen: true })),
      message(Message.PressedEscape()),
      model((m) => {
        expect(m.briefOpen).toBe(false);
      }),
    );
  });

  it("closes the Brief sheet with its close button", () => {
    story(
      update,
      given(createModel("/workstreams/owner/repo/1", { briefOpen: true })),
      message(Message.SetBriefOpen({ open: false })),
      model((m) => {
        expect(m.briefOpen).toBe(false);
      }),
    );
  });

  it("opens the Brief sheet with no selection", () => {
    const selected = moveTo(open(1, [workstream(1, "off")]), 1);
    const withSelection = update(
      selected,
      Message.GotPanelMessage({
        message: PanelMessage.GotSelectionMessage({
          message: SelectionMessage.Selected({
            owner: "brief",
            text: "a",
            context: "a",
            part: "",
            rect: { left: 0, right: 1, top: 0, bottom: 1 },
          }),
        }),
      }),
    ).model;
    expect(Option.exists(withSelection.panel, (panel) => panel.selection !== null)).toBe(true);

    const opened = update(withSelection, Message.SetBriefOpen({ open: true })).model;
    expect(opened.briefOpen).toBe(true);
    expect(Option.exists(opened.panel, (panel) => panel.selection === null)).toBe(true);
  });

  it("opens the Brief on a desktop, and closes it on Escape", () => {
    const opened = update(
      { ...createModel("/workstreams/owner/repo/1"), wide: true },
      Message.SetBriefOpen({ open: true }),
    ).model;
    expect(opened.briefOpen).toBe(true);

    expect(update(opened, Message.PressedEscape()).model.briefOpen).toBe(false);
  });

  it("closes the Brief on a move to another Workstream", () => {
    const opened = update(
      open(1, [workstream(1, "off"), workstream(2, "off")]),
      Message.SetBriefOpen({ open: true }),
    ).model;
    expect(opened.briefOpen).toBe(true);

    expect(moveTo(opened, 2).briefOpen).toBe(false);
  });

  it("gives the switch errors to the Settings overview", () => {
    const { model: next } = update(
      createModel("/settings/switches", { switchErrors: { start: "The switch did not change." } }),
      Message.UrlChanged({ url: urlOf("/settings") }),
    );
    expect(Option.map(next.settingsProgram, (settings) => settings.errors.start)).toEqual(
      Option.some("The switch did not change."),
    );
  });

  it("keeps a switch error until the server gives another value", () => {
    const switches = { start: true, merge: true, repairs: true, held: [] };
    const failed = update(
      createModel("/settings/switches", { switches: Option.some(switches) }),
      Message.ToggleSwitchFailed({ kind: "start", on: false, error: "The switch did not change." }),
    ).model;
    expect(failed.switchErrors).toEqual({ start: "The switch did not change." });

    const same = update(failed, Message.SwitchesChanged({ switches })).model;
    expect(same.switchErrors).toEqual({ start: "The switch did not change." });

    const other = update(
      failed,
      Message.SwitchesChanged({ switches: { ...switches, start: false } }),
    ).model;
    expect(other.switchErrors).toEqual({});
  });

  it("clears the error of a switch when the Owner changes it again", () => {
    const switches = { start: true, merge: true, repairs: true, held: [] };
    const next = update(
      createModel("/settings/switches", {
        switches: Option.some(switches),
        switchErrors: { start: "The switch did not change." },
        switchFailures: { start: false },
      }),
      Message.ToggleSwitchRequested({ kind: "start", on: false }),
    ).model;
    expect(next.switchErrors).toEqual({});
  });

  it("opens the MCP servers of the organization that the page loads after it starts", () => {
    const opened = update(
      createModel("/chat", { organization: "", organizations: [], apps: Option.none() }),
      Message.UrlChanged({ url: urlOf("/settings/mcp-servers") }),
    ).model;
    expect(Option.map(opened.mcpServersProgram, (servers) => servers.organization)).toEqual(
      Option.some(""),
    );

    const loaded = update(
      opened,
      Message.AppsAndOrganizationsLoaded({ apps: [], organizations: ["owner"] }),
    );
    expect(Option.map(loaded.model.mcpServersProgram, (servers) => servers.organization)).toEqual(
      Option.some("owner"),
    );
  });

  it("hides the mark of a Workstream whose issue the Owner answered", () => {
    const row = {
      number: 45,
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
    const next = update(
      createModel("/workstreams", { needsHuman: [row] }),
      Message.UrlChanged({ url: urlOf("/workstreams") }),
    ).model;
    expect(Option.map(next.workstreamsProgram, (list) => list.needsHuman)).toEqual(
      Option.some([row]),
    );

    const answered = update(
      next,
      Message.InboxStoreChanged({
        items: [],
        answered: [
          { id: 301, repository: "owner/shop", issue: 45, time: 0, item: true, mark: true },
        ],
      }),
    ).model;
    expect(Option.map(answered.workstreamsProgram, (list) => list.needsHuman)).toEqual(
      Option.some([]),
    );
  });

  describe("the rows of a missing Workstream", () => {
    const missing = {
      id: 31,
      kind: "missing skills",
      action: null,
      answer: "",
      blockingTodos: [],
      dismissedAt: null,
      issue: 0,
      link: "",
      mergeRefusal: "",
      merging: false,
      organization: "owner",
      pullRequest: 0,
      pullRequestUrl: "",
      questions: [],
      reason: "",
      reportUrl: "",
      repository: "",
      text: "The organization has no Skills Workstream.",
      time: "2026-11-17T08:00:00Z",
      title: "Skills Workstream is missing",
      todo: null,
      withdrawn: false,
      workstream: 0,
      workstreamRepository: "",
      mergeQueuePlace: null,
      mergeQueueSize: 0,
    } as const;
    const other = { ...missing, id: 32, organization: "other-org" };

    it("reads the checkup when the Coordinator chat opens with a missing Workstream item", () => {
      const opened = update(
        createModel("/workstreams", { inbox: [missing, other] }),
        Message.UrlChanged({ url: urlOf("/chat") }),
      );
      expect(opened.model.chat.pipe(Option.map((chat) => chat.trayItems))).toEqual(
        Option.some([missing]),
      );
      expect(
        (opened.commands ?? [])
          .filter(({ name }) => name === "FetchCheckup")
          .map(({ args }) => args),
      ).toEqual([{ organization: "owner" }]);

      const without = update(
        createModel("/workstreams", { inbox: [other] }),
        Message.UrlChanged({ url: urlOf("/chat") }),
      );
      expect((without.commands ?? []).some(({ name }) => name === "FetchCheckup")).toBe(false);
    });

    it("reads the checkup when the Inbox opens with a missing Workstream item", () => {
      const opened = update(
        createModel("/workstreams", { inbox: [missing] }),
        Message.UrlChanged({ url: urlOf("/inbox") }),
      );
      expect(
        (opened.commands ?? [])
          .filter(({ name }) => name === "FetchCheckup")
          .map(({ args }) => args),
      ).toEqual([{ organization: "owner" }]);
    });

    it("gives the setup of the open Inbox the organization that the page loads after it starts", () => {
      const opened = update(
        createModel("/inbox", {
          organization: "",
          organizations: [],
          apps: Option.none(),
          inbox: [missing],
        }),
        Message.UrlChanged({ url: urlOf("/inbox") }),
      ).model;
      expect(
        Option.map(opened.inboxProgram, (inbox) => inbox.workstreamSetup.organization),
      ).toEqual(Option.some(""));

      const loaded = update(
        opened,
        Message.AppsAndOrganizationsLoaded({ apps: [], organizations: ["owner"] }),
      );
      expect(
        Option.map(loaded.model.inboxProgram, (inbox) => inbox.workstreamSetup.organization),
      ).toEqual(Option.some("owner"));
      expect(
        (loaded.commands ?? [])
          .filter(({ name }) => name === "FetchCheckup")
          .map(({ args }) => args),
      ).toEqual([{ organization: "owner" }]);
    });

    it("opens the Coordinator chat when the Owner clicks Create in the Inbox", () => {
      const inbox = update(
        createModel("/workstreams", { inbox: [missing] }),
        Message.UrlChanged({ url: urlOf("/inbox") }),
      ).model;
      const requested = update(
        inbox,
        Message.GotInboxMessage({
          message: ChatMessage.GotWorkstreamSetupMessage({
            message: WorkstreamSetupMessage.WorkstreamRequested({ organization: "owner" }),
          }),
        }),
      );
      expect((requested.commands ?? []).map(({ name, args }) => ({ name, args }))).toEqual([
        { name: "Navigate", args: { path: "/chat" } },
      ]);
    });
  });

  it("drops the Submodel of a screen that the Owner leaves", () => {
    const tasks = update(createModel("/chat"), Message.UrlChanged({ url: urlOf("/tasks") })).model;
    expect(Option.isSome(tasks.tasksProgram)).toBe(true);

    const chat = update(
      tasks,
      Message.UrlChanged({ url: urlOf("/workstreams/owner/shop/12") }),
    ).model;
    expect(Option.isNone(chat.tasksProgram)).toBe(true);
    expect(Option.isSome(chat.chat)).toBe(true);
  });

  it("shows the error of a failed load only while the browser is online", () => {
    const failed = Message.LoadAppFailed({ error: "apps failed" });
    expect(update(createModel("/chat", { online: true }), failed).model.appError).toEqual(
      Option.some("apps failed"),
    );
    expect(update(createModel("/chat", { online: false }), failed).model.appError).toEqual(
      Option.none(),
    );
  });

  it("shows no connecting badge until the start limit ends", () => {
    const starting = createModel("/chat");
    expect(starting.link).toBe("starting");
    expect(update(starting, Message.LiveConnecting()).model.link).toBe("starting");
    expect(update(starting, Message.StartLimitReached()).model.link).toBe("connecting");

    const connected = update(starting, Message.LiveOpened()).model;
    expect(connected.link).toBe("connected");
    expect(update(connected, Message.StartLimitReached()).model.link).toBe("connected");
    expect(update(connected, Message.LiveConnecting()).model.link).toBe("connecting");
  });

  describe("the first open of the live connection", () => {
    it("loads no data again, because the page load read it", () => {
      for (const path of ["/tasks", "/agents"]) {
        const opened = update(createModel("/chat"), Message.UrlChanged({ url: urlOf(path) })).model;
        expect(opened.link).toBe("starting");

        const result = update(opened, Message.LiveOpened());

        expect(result.model.link).toBe("connected");
        expect(names(result.commands)).toEqual([]);
      }
    });

    it("loads no panel data again on a Workstream chat", () => {
      const chat = update(
        createModel("/tasks"),
        Message.UrlChanged({ url: urlOf("/workstreams/owner/repo/1") }),
      ).model;
      expect(Option.isSome(chat.panel)).toBe(true);

      const result = update(chat, Message.LiveOpened());

      expect(names(result.commands)).not.toContain("FetchTasks");
      expect(names(result.commands)).not.toContain("LoadApp");
    });

    it("loads no data again when the open comes after the start limit", () => {
      const tasks = update(
        createModel("/chat"),
        Message.UrlChanged({ url: urlOf("/tasks") }),
      ).model;
      const slow = update(tasks, Message.StartLimitReached()).model;
      expect(slow.link).toBe("connecting");

      const result = update(slow, Message.LiveOpened());

      expect(names(result.commands)).toEqual([]);
    });

    it("loads the data when the first connection fails before it opens", () => {
      const tasks = update(
        createModel("/chat"),
        Message.UrlChanged({ url: urlOf("/tasks") }),
      ).model;
      const failed = update(tasks, Message.LiveConnecting()).model;
      expect(failed.link).toBe("starting");

      const result = update(failed, Message.LiveOpened());

      expect(names(result.commands)).toContain("FetchBoard");
    });

    it("loads the data again after a lost connection", () => {
      const tasks = update(
        createModel("/chat"),
        Message.UrlChanged({ url: urlOf("/tasks") }),
      ).model;
      const agents = update(tasks, Message.UrlChanged({ url: urlOf("/agents") })).model;
      for (const [screen, loaded] of [
        [tasks, "FetchBoard"],
        [agents, "FetchAgents"],
      ] as const) {
        const lost = update(
          update(update(screen, Message.LiveOpened()).model, Message.LiveConnecting()).model,
          Message.LiveOpened(),
        );

        expect(names(lost.commands)).toContain(loaded);
        expect(names(lost.commands)).toContain("LoadApp");
      }
    });

    it("loads the panel data again after a lost connection", () => {
      const chat = update(
        createModel("/tasks"),
        Message.UrlChanged({ url: urlOf("/workstreams/owner/repo/1") }),
      ).model;

      const lost = update(
        update(update(chat, Message.LiveOpened()).model, Message.LiveConnecting()).model,
        Message.LiveOpened(),
      );

      expect(names(lost.commands)).toContain("FetchTasks");
    });

    it("loads the data after a login, because the first read failed", () => {
      const tasks = update(
        createModel("/chat"),
        Message.UrlChanged({ url: urlOf("/tasks") }),
      ).model;
      const loggedIn = update({ ...tasks, loginShown: true }, Message.LoginSucceeded()).model;

      const result = update(loggedIn, Message.LiveOpened());

      expect(names(result.commands)).toContain("FetchBoard");
    });
  });

  it("goes back to the parent page of a settings screen", () => {
    story(
      update,
      given(createModel("/settings/switches")),
      message(Message.GotSwitchesMessage({ message: SwitchesMessage.ClickedBack() })),
      StoryCommand.expectExact(GoBack({ parent: "/settings" })),
      StoryCommand.resolve(GoBack, Message.CompletedGoBack()),
    );
  });

  it("opens a memory file from the fifth segment of the path", () => {
    const { model: next } = update(
      createModel("/chat"),
      Message.UrlChanged({ url: urlOf("/settings/memory/owner/shop/shared") }),
    );
    expect(next.route).toEqual(
      AppRoute.MemoryFile({ owner: "owner", name: "shop", file: "shared" }),
    );
  });

  it("stores the width of the screen", () => {
    story(
      update,
      given(createModel("/chat")),
      message(Message.WideChanged({ wide: false })),
      model((m) => {
        expect(m.wide).toBe(false);
      }),
    );
  });

  it("does not navigate away when staying in same org workstream", () => {
    const route = AppRoute.WorkstreamChat({ owner: "owner", name: "repo", number: 1, search: {} });
    story(
      update,
      given(createModel("/workstreams/owner/repo/1", { route, organization: "owner" })),
      message(Message.SelectOrganization({ organization: "owner" })),
      model((m) => {
        expect(m.organization).toBe("owner");
      }),
    );
  });
});

const workstream = (number: number, autopilot: Workstream["autopilot"]): Workstream => ({
  allTasksClosed: false,
  autopilot,
  brief: "",
  evergreen: false,
  number,
  openTodos: 0,
  readyToMerge: false,
  reportedFinished: false,
  repository: "owner/repo",
  title: `Workstream ${number}`,
});

const storeChanged = (workstreams: Workstream[]) =>
  Message.WorkstreamsStoreChanged({ workstreams, needsHuman: [], working: [] });

const succeeded = (number: number, from: Workstream["autopilot"], to: Workstream["autopilot"]) =>
  Message.SelectAutopilotSucceeded({ repository: "owner/repo", number, from, to });

const open = (number: number, workstreams: Workstream[]): Model => {
  const route = AppRoute.WorkstreamChat({ owner: "owner", name: "repo", number, search: {} });
  return createModel(`/workstreams/owner/repo/${number}`, { route, workstreams });
};

describe("autopilot level update logic", () => {
  it("does not show the choice of one Workstream in another Workstream", () => {
    const workstreams = [workstream(1, "start_and_merge"), workstream(2, "start_and_merge")];
    const { model: next } = update(open(1, workstreams), succeeded(1, "start_and_merge", "off"));

    expect(shownAutopilot(next, "owner/repo", 1)).toBe("off");
    expect(shownAutopilot(next, "owner/repo", 2)).toBe("start_and_merge");
  });

  it("drops the choice when the store gives a new level for the Workstream", () => {
    const { model: chosen } = update(
      open(1, [workstream(1, "start_and_merge"), workstream(2, "merge")]),
      succeeded(1, "start_and_merge", "off"),
    );
    const { model: moved } = update(
      { ...chosen, route: parseRoute(urlOf("/workstreams")) },
      storeChanged([workstream(1, "start"), workstream(2, "merge")]),
    );

    expect(Option.isNone(moved.chosenAutopilot)).toBe(true);
    expect(shownAutopilot(moved, "owner/repo", 1)).toBe("start");
  });

  it("stores no choice when the store gave the new level before the reply", () => {
    const { model: next } = update(
      open(1, [workstream(1, "off")]),
      succeeded(1, "start_and_merge", "off"),
    );

    expect(Option.isNone(next.chosenAutopilot)).toBe(true);
    expect(shownAutopilot(next, "owner/repo", 1)).toBe("off");
  });
});

const settingOfTask =
  "/workstreams/owner/repo/7?tab=tasks&setting=implementer&task=owner%2Frepo%2F9";

const enter = (path: string, wide: boolean) =>
  update({ ...createModel("/chat"), wide }, Message.UrlChanged({ url: urlOf(path) })).model;

describe("a task card of the Lead chat", () => {
  const tapTask = Message.GotChatMessage({
    message: ChatMessage.ClickedTaskCard({ repository: "owner/repo", number: 9 }),
  });
  const path = "/workstreams/owner/repo/7?tab=agents";

  it("opens the Tasks sheet of a phone, closes the Brief sheet, and gives the task to the panel", () => {
    const next = update({ ...enter(path, false), briefOpen: true }, tapTask).model;

    expect(next.mobileTasksOpen).toBe(true);
    expect(next.briefOpen).toBe(false);
    expect(Option.map(next.panel, (panel) => panel.tab)).toEqual(Option.some("tasks"));
    expect(Option.map(next.panel, (panel) => panel.tasks.pendingOpen)).toEqual(
      Option.some(Option.some({ repository: "owner/repo", number: 9 })),
    );
  });

  it("does not open the Tasks sheet on a desktop, and gives the task to the panel", () => {
    const next = update(enter(path, true), tapTask).model;

    expect(next.mobileTasksOpen).toBe(false);
    expect(Option.map(next.panel, (panel) => panel.tab)).toEqual(Option.some("tasks"));
    expect(Option.map(next.panel, (panel) => panel.tasks.pendingOpen)).toEqual(
      Option.some(Option.some({ repository: "owner/repo", number: 9 })),
    );
  });
});

describe("the panel that the address of a Workstream asks for", () => {
  it("opens the tab and asks for the setting sheet of the task", () => {
    const next = enter(settingOfTask, true);

    expect(Option.map(next.panel, (panel) => panel.tab)).toEqual(Option.some("tasks"));
    expect(Option.map(next.panel, (panel) => panel.opening)).toEqual(
      Option.some(
        Option.some({
          setting: "implementer",
          task: Option.some({ repository: "owner/repo", number: 9 }),
        }),
      ),
    );
  });

  it("opens the Details tab and asks for the setting sheet of the Workstream", () => {
    const next = enter("/workstreams/owner/repo/7?tab=details&setting=lead", true);

    expect(Option.map(next.panel, (panel) => panel.tab)).toEqual(Option.some("details"));
    expect(Option.map(next.panel, (panel) => panel.opening)).toEqual(
      Option.some(Option.some({ setting: "lead", task: Option.none() })),
    );
  });

  it("asks for no sheet when the setting does not fit the tab", () => {
    const next = enter("/workstreams/owner/repo/7?tab=agents&setting=lead", true);

    expect(Option.map(next.panel, (panel) => panel.tab)).toEqual(Option.some("agents"));
    expect(Option.map(next.panel, (panel) => Option.isNone(panel.opening))).toEqual(
      Option.some(true),
    );
  });

  it("opens the panel sheet on a phone, and not on a desktop", () => {
    expect(enter(settingOfTask, false).mobileTasksOpen).toBe(true);
    expect(enter(settingOfTask, true).mobileTasksOpen).toBe(false);
  });

  it.each([false, true])(
    "opens the Brief and the tab Tasks for the Brief tab (wide: %s)",
    (wide) => {
      const next = enter("/workstreams/owner/repo/7?tab=brief", wide);

      expect(next.briefOpen).toBe(true);
      expect(next.mobileTasksOpen).toBe(false);
      expect(Option.map(next.panel, (panel) => panel.tab)).toEqual(Option.some("tasks"));
    },
  );

  it("acts as before for an address with no search", () => {
    const next = enter("/workstreams/owner/repo/7", false);

    expect(Option.map(next.panel, (panel) => panel.tab)).toEqual(Option.some("tasks"));
    expect(Option.map(next.panel, (panel) => Option.isNone(panel.opening))).toEqual(
      Option.some(true),
    );
    expect(next.mobileTasksOpen).toBe(false);
    expect(next.briefOpen).toBe(false);
  });
});

describe("the users of a pause banner", () => {
  it("opens the list on the first toggle and closes it on the second toggle", () => {
    const opened = update(
      createModel("/tasks"),
      Message.ToggledPauseUsers({ harness: "antigravity" }),
    ).model;

    expect(opened.pausesExpanded).toEqual(["antigravity"]);

    const closed = update(opened, Message.ToggledPauseUsers({ harness: "antigravity" })).model;

    expect(closed.pausesExpanded).toEqual([]);
  });

  it("closes the list on the next screen", () => {
    const expanded = update(
      createModel("/tasks"),
      Message.ToggledPauseUsers({ harness: "antigravity" }),
    ).model;

    const { model: next } = update(expanded, Message.UrlChanged({ url: urlOf("/settings/roles") }));

    expect(next.pausesExpanded).toEqual([]);
  });
});

describe("the network banner", () => {
  const lostAt = "2026-09-28T12:00:00Z";

  it("shows the time of the loss and goes away at the end of the pause", () => {
    const lost = update(
      createModel("/tasks"),
      Message.NetworkChanged({ network: { lostAt } }),
    ).model;

    expect(lost.networkLostAt).toEqual(Option.some(lostAt));

    const back = update(lost, Message.NetworkChanged({ network: { lostAt: null } })).model;

    expect(back.networkLostAt).toEqual(Option.none());
  });
});

const moveTo = (from: Model, number: number): Model =>
  update(from, Message.UrlChanged({ url: urlOf(`/workstreams/owner/repo/${number}`) })).model;

describe("workstream chat state update logic", () => {
  it("shows the Autopilot error in the Workstream of the request only", () => {
    const requested = update(
      open(1, [workstream(1, "off"), workstream(2, "off")]),
      Message.SelectAutopilotRequested({ level: "merge" }),
    ).model;
    expect(requested.autopilotBusy).toBe(true);

    const moved = moveTo(requested, 2);
    expect(moved.autopilotBusy).toBe(false);

    const failed = update(
      moved,
      Message.SelectAutopilotFailed({ repository: "owner/repo", number: 1, error: "refused" }),
    ).model;
    expect(failed.autopilotBusy).toBe(false);
    expect(failed.autopilotError).toBe("");

    const failedInOpen = update(
      requested,
      Message.SelectAutopilotFailed({ repository: "owner/repo", number: 1, error: "refused" }),
    ).model;
    expect(failedInOpen.autopilotBusy).toBe(false);
    expect(failedInOpen.autopilotError).toBe("refused");
  });

  it("clears the Autopilot error and the pending state on a move to another Workstream", () => {
    const failed = update(
      open(1, [workstream(1, "off"), workstream(2, "off")]),
      Message.SelectAutopilotFailed({ repository: "owner/repo", number: 1, error: "refused" }),
    ).model;
    expect(failed.autopilotError).toBe("refused");

    const moved = moveTo({ ...failed, autopilotBusy: true }, 2);
    expect(moved.autopilotError).toBe("");
    expect(moved.autopilotBusy).toBe(false);
  });

  it("shows the close error in the Workstream of the request only", () => {
    const requested = update(
      open(1, [workstream(1, "off"), workstream(2, "off")]),
      Message.CloseWorkstreamRequested(),
    ).model;
    expect(requested.closeBusy).toBe(true);

    const moved = moveTo(requested, 2);
    expect(moved.closeBusy).toBe(false);

    const failed = update(
      moved,
      Message.CloseWorkstreamFailed({ repository: "owner/repo", number: 1, error: "refused" }),
    ).model;
    expect(failed.closeBusy).toBe(false);
    expect(failed.closeError).toBe("");

    const closed = update(
      { ...moved, closeBusy: true },
      Message.CloseWorkstreamSucceeded({ repository: "owner/repo", number: 1 }),
    ).model;
    expect(closed.closeBusy).toBe(true);

    const failedInOpen = update(
      requested,
      Message.CloseWorkstreamFailed({ repository: "owner/repo", number: 1, error: "refused" }),
    ).model;
    expect(failedInOpen.closeBusy).toBe(false);
    expect(failedInOpen.closeError).toBe("refused");
  });

  it("clears the close error on a move to another Workstream", () => {
    const failed = update(
      open(1, [workstream(1, "off"), workstream(2, "off")]),
      Message.CloseWorkstreamFailed({ repository: "owner/repo", number: 1, error: "refused" }),
    ).model;
    expect(failed.closeError).toBe("refused");

    expect(moveTo(failed, 2).closeError).toBe("");
  });

  it("closes the Tasks sheet of a phone on a move to another Workstream", () => {
    const opened = update(
      open(1, [workstream(1, "off"), workstream(2, "off")]),
      Message.SetMobileTasksOpen({ open: true }),
    ).model;
    expect(opened.mobileTasksOpen).toBe(true);

    expect(moveTo(opened, 2).mobileTasksOpen).toBe(false);
  });
});

const upgradeOf = (overrides: Partial<Upgrade>): Upgrade => ({
  step: "idle",
  tries: 0,
  failure: "",
  nextTry: null,
  ...overrides,
});

describe("upgrade update logic", () => {
  it("keeps the step, the tries, the failure and the next try of the state", () => {
    story(
      update,
      given(createModel("/settings")),
      message(
        Message.UpgradeChanged({
          upgrade: upgradeOf({
            step: "retry",
            tries: 3,
            failure: "download failed",
            nextTry: "2026-11-08T10:00:40Z",
          }),
        }),
      ),
      model((m) => {
        expect(m.upgrade.step).toBe("retry");
        expect(m.upgrade.tries).toBe(3);
        expect(m.upgrade.failure).toBe("download failed");
        expect(m.upgrade.nextTry).toEqual(Option.some(Date.parse("2026-11-08T10:00:40Z")));
      }),
    );
  });

  it("clears the next try when the step is not retry", () => {
    story(
      update,
      given(
        createModel("/settings", {
          upgrade: {
            ...initialModel(parseRoute(urlOf("/settings"))).upgrade,
            step: "retry",
            nextTry: Option.some(1),
          },
        }),
      ),
      message(Message.UpgradeChanged({ upgrade: upgradeOf({ step: "release", tries: 1 }) })),
      model((m) => {
        expect(m.upgrade.nextTry).toEqual(Option.none());
      }),
    );
  });

  it("applies the response of the start when no live state came first", () => {
    story(
      update,
      given(createModel("/settings")),
      message(Message.StartUpgradeRequested()),
      StoryCommand.resolve(
        StartUpgrade,
        Message.StartUpgradeSucceeded({ upgrade: upgradeOf({ step: "release" }) }),
      ),
      model((m) => {
        expect(m.upgrade.step).toBe("release");
      }),
    );
  });

  it("ignores the response of the start when a live state came first", () => {
    story(
      update,
      given(
        createModel("/settings", {
          upgrade: {
            ...initialModel(parseRoute(urlOf("/settings"))).upgrade,
            awaitingStart: true,
          },
        }),
      ),
      message(Message.UpgradeChanged({ upgrade: upgradeOf({ step: "drain" }) })),
      message(Message.StartUpgradeSucceeded({ upgrade: upgradeOf({ step: "release" }) })),
      model((m) => {
        expect(m.upgrade.step).toBe("drain");
      }),
    );
  });

  it("ignores the response of the start when a live idle state came first", () => {
    story(
      update,
      given(
        createModel("/settings", {
          upgrade: {
            ...initialModel(parseRoute(urlOf("/settings"))).upgrade,
            awaitingStart: true,
          },
        }),
      ),
      message(
        Message.UpgradeChanged({
          upgrade: upgradeOf({ step: "idle", failure: "v0.2.0 is the newest release." }),
        }),
      ),
      message(Message.StartUpgradeSucceeded({ upgrade: upgradeOf({ step: "release" }) })),
      model((m) => {
        expect(m.upgrade.step).toBe("idle");
        expect(m.upgrade.failure).toBe("v0.2.0 is the newest release.");
      }),
    );
  });

  it("shows the text of a refused start", () => {
    story(
      update,
      given(createModel("/settings")),
      message(Message.StartUpgradeFailed({ error: "An upgrade runs now." })),
      model((m) => {
        expect(m.upgrade.failure).toBe("An upgrade runs now.");
      }),
    );
  });

  it("shows no old error and no old changes when the dialog opens again", () => {
    const info = Message.UpgradeInfoLoaded({ version: null, drain: null, upgrade: null });
    story(
      update,
      given(createModel("/settings")),
      message(Message.ShowUpgradeChanges()),
      StoryCommand.resolve(
        LoadReleaseChanges,
        Message.ReleaseChangesFailed({ error: "TypeError: Failed to fetch" }),
      ),
      StoryCommand.resolve(CheckUpgrade, info),
      model((m) => {
        expect(m.upgrade.changesError).toBe("TypeError: Failed to fetch");
      }),
      message(Message.HideUpgradeChanges()),
      message(Message.ShowUpgradeChanges()),
      model((m) => {
        expect(m.upgrade.changesError).toBe("");
        expect(m.upgrade.changes).toEqual(Option.none());
      }),
      StoryCommand.resolve(
        LoadReleaseChanges,
        Message.ReleaseChangesLoaded({ changes: ["Fix the memory scroll"] }),
      ),
      StoryCommand.resolve(CheckUpgrade, info),
      model((m) => {
        expect(m.upgrade.changesError).toBe("");
        expect(m.upgrade.changes).toEqual(Option.some(["Fix the memory scroll"]));
      }),
    );
  });

  it("clears the error of the changes when the read succeeds", () => {
    story(
      update,
      given(createModel("/settings")),
      message(Message.ReleaseChangesFailed({ error: "TypeError: Failed to fetch" })),
      message(Message.ReleaseChangesLoaded({ changes: ["Fix the memory scroll"] })),
      model((m) => {
        expect(m.upgrade.changesError).toBe("");
        expect(m.upgrade.changes).toEqual(Option.some(["Fix the memory scroll"]));
      }),
    );
  });
});
