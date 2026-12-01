import { Option } from "effect";
import * as Scene from "foldkit/scene";
import { describe, it } from "bun:test";
import { initialModel, type Model, type TaskLine } from "./model";
import { update } from "./update";
import { view } from "./view";

const line = (number: number, overrides: Partial<TaskLine> = {}): TaskLine => ({
  blockedBy: [],
  startWait: "",
  merging: false,
  depth: 0,
  evergreen: false,
  implementer: null,
  kind: "task",
  number,
  otherRepository: false,
  repository: "owner/shop",
  state: "open",
  title: `Task ${number}`,
  url: `https://github.com/owner/shop/issues/${number}`,
  pausedUntil: null,
  wait: "",
  ...overrides,
});

const project = line(1, { kind: "project", title: "Search page" });
const closed = line(2, { depth: 1, state: "closed" });

const createModel = (lines: readonly TaskLine[], overrides: Partial<Model> = {}): Model => ({
  ...initialModel({ owner: "owner", name: "shop", number: 12, instance: "side" }),
  lines: Option.some(lines),
  ...overrides,
});

const filterText = Scene.text("No tasks match the filter.", { exact: true });
const noTasks = Scene.text("No tasks.", { exact: true });

describe("a Project with only closed tasks", () => {
  it("stays with its progress and shows the filter text below it when the filter is on", () => {
    Scene.scene(
      { update, view },
      Scene.given(createModel([project, closed])),
      Scene.expect(Scene.role("link", { name: "Search page" })).toExist(),
      Scene.expect(Scene.text("1/1", { exact: true })).toExist(),
      Scene.expect(filterText).toExist(),
      Scene.expect(noTasks).toBeAbsent(),
    );
  });

  it("shows its closed tasks and no filter text when Show closed tasks is on", () => {
    Scene.scene(
      { update, view },
      Scene.given(createModel([project, closed], { showClosed: true })),
      Scene.expect(Scene.text("#2 Task 2")).toExist(),
      Scene.expect(filterText).toBeAbsent(),
      Scene.expect(noTasks).toBeAbsent(),
    );
  });

  it("shows no filter text below it when it is folded", () => {
    Scene.scene(
      { update, view },
      Scene.given(createModel([project, closed], { folded: [project.url] })),
      Scene.expect(Scene.role("link", { name: "Search page" })).toExist(),
      Scene.expect(filterText).toBeAbsent(),
      Scene.expect(noTasks).toBeAbsent(),
    );
  });
});

describe("a Project that shows a task", () => {
  it("shows no filter text", () => {
    Scene.scene(
      { update, view },
      Scene.given(createModel([project, closed, line(3, { depth: 1 })])),
      Scene.expect(Scene.text("#3 Task 3")).toExist(),
      Scene.expect(filterText).toBeAbsent(),
    );
  });
});

describe("a Project with no task", () => {
  it("shows no filter text", () => {
    Scene.scene(
      { update, view },
      Scene.given(createModel([project])),
      Scene.expect(filterText).toBeAbsent(),
    );
  });
});

describe("a Workstream with only closed tasks", () => {
  it("shows the filter text at the top of the list in place of No tasks", () => {
    Scene.scene(
      { update, view },
      Scene.given(createModel([line(5, { state: "closed" })])),
      Scene.expect(filterText).toExist(),
      Scene.expect(noTasks).toBeAbsent(),
    );
  });
});

describe("a Workstream with no task", () => {
  it("shows No tasks, with the filter off and on", () => {
    for (const showClosed of [false, true]) {
      Scene.scene(
        { update, view },
        Scene.given(createModel([], { showClosed })),
        Scene.expect(noTasks).toExist(),
        Scene.expect(filterText).toBeAbsent(),
      );
    }
  });
});
