import { Schema } from "effect";
import { describe, expect, it } from "bun:test";
import { onEvent, onReopen } from "./events";

const Count = Schema.Struct({ chat: Schema.String, count: Schema.Number });

describe("the live event listener", () => {
  it("gives the listener the decoded data of an event", () => {
    const source = new EventTarget();
    const heard: (typeof Count.Type)[] = [];
    onEvent(source, "unread", Count, (data) => heard.push(data));

    source.dispatchEvent(new MessageEvent("unread", { data: '{"chat":"a","count":2}' }));

    expect(heard).toEqual([{ chat: "a", count: 2 }]);
  });

  it("does not call the listener for data that does not decode", () => {
    const source = new EventTarget();
    const heard: (typeof Count.Type)[] = [];
    onEvent(source, "unread", Count, (data) => heard.push(data));

    source.dispatchEvent(new MessageEvent("unread", { data: '{"chat":"a","count":"two"}' }));
    source.dispatchEvent(new MessageEvent("unread", { data: "not json" }));

    expect(heard).toEqual([]);
  });

  it("ignores an event of another name and stops after the remove call", () => {
    const source = new EventTarget();
    const heard: (typeof Count.Type)[] = [];
    const remove = onEvent(source, "unread", Count, (data) => heard.push(data));

    source.dispatchEvent(new MessageEvent("inbox", { data: '{"chat":"a","count":2}' }));
    remove();
    source.dispatchEvent(new MessageEvent("unread", { data: '{"chat":"a","count":2}' }));

    expect(heard).toEqual([]);
  });
});

describe("the reload of a source that opens again", () => {
  it("does not reload at the first open and reloads at each later open", () => {
    const source = new EventTarget();
    let reloads = 0;
    onReopen(source, () => reloads++);

    source.dispatchEvent(new Event("open"));
    expect(reloads).toBe(0);

    source.dispatchEvent(new Event("open"));
    source.dispatchEvent(new Event("open"));
    expect(reloads).toBe(2);
  });

  it("reloads at the first open that follows an error", () => {
    const source = new EventTarget();
    let reloads = 0;
    onReopen(source, () => reloads++);

    source.dispatchEvent(new Event("error"));
    source.dispatchEvent(new Event("open"));

    expect(reloads).toBe(1);
  });

  it("stops after the remove call", () => {
    const source = new EventTarget();
    let reloads = 0;
    const remove = onReopen(source, () => reloads++);

    source.dispatchEvent(new Event("open"));
    remove();
    source.dispatchEvent(new Event("open"));

    expect(reloads).toBe(0);
  });
});
