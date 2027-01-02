import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { stubGlobal, unstubAllGlobals } from "@/testing/globals";
import { currentWorkstreams, loadWorkstreams } from "./workstreams";

// The HTTP client keeps the first fetch that it reads, so the stub is one function and each test sets its answer.
let answer: (path: string) => Response | Promise<Response> = () => Response.json({ data: [] });

beforeAll(() => {
  stubGlobal("location", new URL("http://localhost/"));
  stubGlobal("fetch", async (input: URL | string) =>
    answer(new URL(String(input), "http://localhost").pathname),
  );
});

afterAll(() => {
  unstubAllGlobals();
});

describe("the read of the Workstream list", () => {
  it("shows a clear text when the request fails", async () => {
    answer = () => Promise.reject(new TypeError("offline"));

    await Effect.runPromise(loadWorkstreams());

    const state = currentWorkstreams();
    expect(state.error).toBe("No network connection.");
    expect(state.list).toBeUndefined();
    expect(state.needsHuman).toEqual([]);
    expect(state.working.size).toBe(0);
  });

  it("keeps the text of the answer as the error", async () => {
    answer = () => Response.json({ error: "boom" }, { status: 500 });

    await Effect.runPromise(loadWorkstreams());

    expect(currentWorkstreams().error).toBe("boom");
  });

  it("shows the status when the answer is a page and not JSON", async () => {
    answer = () => new Response("<html>Bad Gateway</html>", { status: 502 });

    await Effect.runPromise(loadWorkstreams());

    expect(currentWorkstreams().error).toBe("The server is not available (502).");
  });

  it("clears the error when a later request succeeds", async () => {
    answer = () => Response.json({ error: "boom" }, { status: 500 });
    await Effect.runPromise(loadWorkstreams());
    expect(currentWorkstreams().error).toBe("boom");
    answer = (path) => Response.json({ data: path === "/api/agents" ? { groups: [] } : [] });

    await Effect.runPromise(loadWorkstreams());

    expect(currentWorkstreams().error).toBeUndefined();
    expect(currentWorkstreams().list).toEqual([]);
  });
});
