/**
 * String, number and JSON flags. fetch and EventSource are fakes: the answers have the
 * shape the production API gave to a client key on 2026-12-27.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient, type RollgateBrowserClient } from "./index";

type Entry = { type: string; value: unknown; enabled?: boolean };
const reply = (entries: Record<string, Entry>, etag?: string) => {
  const list = Object.entries(entries).map(
    ([key, e]) => [key, { key, enabled: true, ...e }] as const,
  );
  const reason = (on: boolean) => ({ kind: on ? "FALLTHROUGH" : "OFF" });
  return {
    ok: true,
    status: 200,
    headers: { get: (h: string) => (h === "ETag" ? (etag ?? null) : null) },
    json: async () => ({
      flags: Object.fromEntries(list.map(([k, e]) => [k, e.enabled])),
      reasons: Object.fromEntries(list.map(([k, e]) => [k, reason(e.enabled)])),
      values: Object.fromEntries(list),
    }),
  };
};
const text = (value: string) => ({ title: { type: "string", value } });
const userOf = (url: string) => new URL(url).searchParams.get("user_id");

const mockFetch = vi.fn();
class FakeEventSource {
  static last: FakeEventSource;
  handlers: Record<string, (e: { data: string }) => void> = {};
  onerror: (() => void) | null = null;
  constructor() {
    FakeEventSource.last = this;
  }
  addEventListener(name: string, fn: (e: { data: string }) => void) {
    this.handlers[name] = fn;
  }
  close() {}
}

let client: RollgateBrowserClient | undefined;
const start = async (
  options = {},
  user: { id: string } | null = { id: "a" },
) => {
  client = createClient("key", user, {
    refreshInterval: 0,
    retry: { maxRetries: 0 },
    telemetry: { enabled: false },
    ...options,
  });
  await client.waitForInitialization();
  return client;
};
const settle = () => new Promise((done) => setTimeout(done, 20));

beforeEach(() => {
  mockFetch.mockReset();
  vi.stubGlobal("fetch", mockFetch);
  vi.stubGlobal("EventSource", FakeEventSource);
});
afterEach(() => {
  client?.close();
  client = undefined;
  vi.unstubAllGlobals();
});

describe("typed values", () => {
  it("reads string, number, JSON and boolean flags", async () => {
    mockFetch.mockResolvedValue(
      reply({
        title: { type: "string", value: "Ciao" },
        empty: { type: "string", value: "" },
        limit: { type: "number", value: 0 },
        theme: { type: "json", value: { color: "red" } },
        list: { type: "json", value: [1, 2] },
        on: { type: "boolean", value: true },
      }),
    );
    const c = await start();
    expect(c.getString("title", "x")).toBe("Ciao");
    expect(c.getString("empty", "x")).toBe("");
    expect(c.getNumber("limit", 5)).toBe(0);
    expect(c.getJSON("theme", {})).toEqual({ color: "red" });
    expect(c.getJSON("list", [] as number[])).toEqual([1, 2]);
    expect(c.getValue("on", false)).toBe(true);
    expect(c.getValueDetail("title", "x")).toEqual({
      value: "Ciao",
      reason: { kind: "FALLTHROUGH" },
    });
    expect(c.isEnabled("title")).toBe(true);
  });

  it("returns the default when the flag is off, unknown, null or of another type", async () => {
    mockFetch.mockResolvedValue(
      reply({
        off: { type: "string", value: "hidden", enabled: false },
        none: { type: "json", value: null },
        text: { type: "string", value: "12" },
        list: { type: "json", value: [1] },
        on: { type: "boolean", value: true },
      }),
    );
    const c = await start();
    expect(c.getString("off", "x")).toBe("x");
    expect(c.getValueDetail("off", "x").reason.kind).toBe("OFF");
    expect(c.getValue("off", true)).toBe(false);
    expect(c.getString("missing", "x")).toBe("x");
    expect(c.getValueDetail("missing", "x").reason.kind).toBe("UNKNOWN");
    expect(c.getValue("missing", true)).toBe(true);
    expect(c.getJSON("none", { a: 1 })).toEqual({ a: 1 });
    expect(c.getNumber("text", 5)).toBe(5);
    expect(c.getJSON("list", {})).toEqual({});
    expect(c.getString("on", "x")).toBe("x");
    expect(c.getJSON("toString", "x")).toBe("x");
  });

  it("returns the default before the client is ready and when the first read fails", async () => {
    mockFetch.mockRejectedValue(new Error("offline"));
    const c = createClient("key", null, {
      refreshInterval: 0,
      initCanFail: true,
      retry: { maxRetries: 0 },
    });
    client = c;
    expect(c.getValueDetail("title", "x")).toEqual({
      value: "x",
      reason: { kind: "ERROR", errorKind: "CLIENT_NOT_READY" },
    });
    await c.waitForInitialization();
    expect(c.getString("title", "x")).toBe("x");
  });

  it("keeps the last values when a refresh fails", async () => {
    mockFetch.mockResolvedValueOnce(reply(text("Ciao")));
    const c = await start();
    mockFetch.mockRejectedValue(new Error("offline"));
    await expect(c.refresh()).rejects.toThrow();
    expect(c.getString("title", "x")).toBe("Ciao");
  });

  it("emits flag-changed when only the text changes, and once per flag", async () => {
    mockFetch.mockResolvedValueOnce(reply(text("one")));
    const c = await start();
    const changed = vi.fn();
    c.on("flag-changed", changed);
    mockFetch.mockResolvedValueOnce(reply(text("one")));
    await c.refresh();
    expect(changed).not.toHaveBeenCalled();
    mockFetch.mockResolvedValueOnce(reply(text("two")));
    await c.refresh();
    expect(changed.mock.calls).toEqual([["title", true]]);
    expect(c.getString("title")).toBe("two");
  });

  it("emits nothing at start when the cached flags have not changed", async () => {
    const store: Record<string, string> = {};
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => (store[k] = v),
      removeItem: (k: string) => delete store[k],
    });
    mockFetch.mockImplementation(async () => reply(text("one")));
    const cache = { storageKey: "flags" };
    (await start({ cache })).close();
    const ready = start({ cache });
    const changed = vi.fn();
    client!.on("flag-changed", changed);
    await ready;
    expect(Object.keys(store)).toEqual(["flags"]);
    expect(client!.getString("title")).toBe("one");
    expect(changed).not.toHaveBeenCalled();
  });

  it("returns the same JSON object until its value changes", async () => {
    const theme = (color: string) =>
      reply({ theme: { type: "json", value: { color } } });
    mockFetch.mockResolvedValueOnce(theme("red"));
    const c = await start();
    const first = c.getJSON("theme", {});
    mockFetch.mockResolvedValueOnce(theme("red"));
    await c.refresh();
    expect(c.getJSON("theme", {})).toBe(first);
    mockFetch.mockResolvedValueOnce(theme("blue"));
    await c.refresh();
    expect(c.getJSON("theme", {})).toEqual({ color: "blue" });
  });
});

describe("change of user", () => {
  it("reads the new user when the late answer for the previous one is a 304", async () => {
    mockFetch.mockResolvedValueOnce(reply(text("a"), '"e1"'));
    const c = await start();
    let answerA = (_: unknown) => {};
    mockFetch.mockImplementation((url: string) =>
      userOf(url) === "a"
        ? new Promise((done) => (answerA = done))
        : settle().then(() => reply(text("b"))),
    );
    const late = c.refresh();
    await settle();
    c.identify({ id: "b" });
    answerA({ ok: false, status: 304, headers: { get: () => null } });
    await late;
    expect(c.getString("title")).toBe("b");
  });

  it("sends nothing after close()", async () => {
    mockFetch.mockResolvedValueOnce(reply(text("a")));
    const c = await start();
    const answers: Array<(r: unknown) => void> = [];
    mockFetch.mockImplementation(
      () => new Promise((done) => answers.push(done)),
    );
    c.refresh();
    await settle();
    c.identify({ id: "b" }).catch(() => {});
    await settle();
    const sent = mockFetch.mock.calls.length;
    c.close();
    answers.forEach((answer) => answer(reply(text("a"))));
    await settle();
    expect(mockFetch.mock.calls.length).toBe(sent);
  });

  it("drops an answer for the previous user that comes late", async () => {
    mockFetch.mockResolvedValueOnce(reply(text("a1")));
    const c = await start();
    let answerA = (_: unknown) => {};
    mockFetch.mockImplementation((url: string) =>
      userOf(url) === "a"
        ? new Promise((done) => (answerA = done))
        : Promise.resolve(reply(text("b"))),
    );
    const late = c.refresh();
    await settle();
    await c.identify({ id: "b" });
    expect(c.getString("title")).toBe("b");
    answerA(reply({ title: { type: "string", value: "a2", enabled: false } }));
    await late;
    expect(c.getString("title")).toBe("b");
    expect(c.isEnabled("title")).toBe(true);
  });

  it("is ready only with the flags of the user set during the first read", async () => {
    let answerA = (_: unknown) => {};
    mockFetch.mockImplementation((url: string) =>
      userOf(url) === "a"
        ? new Promise((done) => (answerA = done))
        : settle().then(() => reply(text("b"))),
    );
    const ready = start();
    await settle();
    const identified = client!.identify({ id: "b" });
    answerA(reply(text("a")));
    await ready;
    expect(client!.getString("title")).toBe("b");
    await identified;
  });

  it("does not show the previous user's value when the new read fails", async () => {
    mockFetch.mockResolvedValueOnce(reply(text("a")));
    const c = await start();
    mockFetch.mockRejectedValue(new Error("offline"));
    await expect(c.identify({ id: "b" })).rejects.toThrow();
    expect(c.getString("title", "x")).toBe("x");
  });

  it("does not send the previous user's ETag, and keeps it for the same user", async () => {
    mockFetch.mockImplementation(async () => reply(text("a"), '"e1"'));
    const c = await start();
    const sent = () =>
      mockFetch.mock.calls[mockFetch.mock.calls.length - 1][1].headers[
        "If-None-Match"
      ];
    await c.identify({ id: "a" });
    expect(sent()).toBe('"e1"');
    await c.identify({ id: "b" });
    expect(sent()).toBeUndefined();
    await c.reset();
    expect(sent()).toBeUndefined();
  });
});

describe("streaming", () => {
  const init = (flags: Record<string, boolean>) =>
    FakeEventSource.last.handlers.init({ data: JSON.stringify({ flags }) });

  it("keeps off what init turned off when the read after it fails", async () => {
    mockFetch.mockResolvedValueOnce(reply(text("one")));
    const c = await start({ streaming: true });
    mockFetch.mockRejectedValue(new Error("over quota"));
    init({ title: false });
    await settle();
    expect(c.isEnabled("title")).toBe(false);
    expect(c.getString("title", "x")).toBe("x");
  });

  it("without a user takes only the offs of init, and emits nothing in vain", async () => {
    const flags = () =>
      reply({
        partial: { type: "boolean", value: false, enabled: false },
        on: { type: "boolean", value: true },
      });
    mockFetch.mockImplementation(async () => flags());
    const c = await start({ streaming: true }, null);
    const changed = vi.fn();
    c.on("flag-changed", changed);
    init({ partial: true, on: true });
    await settle();
    expect(c.isEnabled("partial")).toBe(false);
    expect(changed).not.toHaveBeenCalled();
    mockFetch.mockRejectedValue(new Error("over quota"));
    init({ partial: true, on: false });
    await settle();
    expect(changed.mock.calls).toEqual([["on", false]]);
  });

  it("ignores the init of the user the stream opened with after identify()", async () => {
    mockFetch.mockImplementation(async (url: string) =>
      reply({
        f: { type: "boolean", value: true, enabled: userOf(url) === "b" },
      }),
    );
    const c = await start({ streaming: true });
    await c.identify({ id: "b" });
    const changed = vi.fn();
    c.on("flag-changed", changed);
    init({ f: false });
    await settle();
    expect(c.isEnabled("f")).toBe(true);
    expect(changed).not.toHaveBeenCalled();
  });

  it("turns off after identify() what is off for everyone in an anonymous stream", async () => {
    mockFetch.mockImplementation(async () =>
      reply({ f: { type: "boolean", value: true } }),
    );
    const c = await start({ streaming: true }, null);
    await c.identify({ id: "b" });
    mockFetch.mockRejectedValue(new Error("over quota"));
    init({ f: false });
    await settle();
    expect(c.isEnabled("f")).toBe(false);
  });

  it("is not turned back on by a read older than init", async () => {
    const state = (enabled: boolean) =>
      reply({ f: { type: "boolean", value: enabled, enabled } });
    mockFetch.mockResolvedValueOnce(state(true));
    const c = await start({ streaming: true });
    let answer = (_: unknown) => {};
    mockFetch.mockReturnValueOnce(new Promise((done) => (answer = done)));
    mockFetch.mockResolvedValueOnce(state(false));
    c.refresh();
    await settle();
    init({ f: false });
    answer(state(true));
    await settle();
    expect(c.isEnabled("f")).toBe(false);
  });

  it("does not read again after init when it knows all flags are boolean", async () => {
    mockFetch.mockImplementation(async () =>
      reply({ f: { type: "boolean", value: true } }),
    );
    const c = await start({ streaming: true });
    init({ f: false });
    await settle();
    expect(c.isEnabled("f")).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    init({ f: false, added: true });
    await settle();
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("reads the values again after init and flag-changed, without the old ETag", async () => {
    mockFetch.mockResolvedValueOnce(reply(text("one"), '"e1"'));
    const c = await start({ streaming: true });
    mockFetch.mockResolvedValueOnce(reply(text("two"), '"e2"'));
    FakeEventSource.last.handlers.init({
      data: JSON.stringify({ flags: { title: true } }),
    });
    await settle();
    expect(c.getString("title")).toBe("two");
    expect(mockFetch.mock.calls[1][1].headers["If-None-Match"]).toBeUndefined();
    mockFetch.mockResolvedValueOnce(reply(text("three")));
    FakeEventSource.last.handlers["flag-changed"]({ data: "{}" });
    await settle();
    expect(c.getString("title")).toBe("three");
  });

  it("reads again when a change comes during a read", async () => {
    mockFetch.mockResolvedValueOnce(reply(text("one")));
    const c = await start({ streaming: true });
    let answer = (_: unknown) => {};
    mockFetch.mockReturnValueOnce(new Promise((done) => (answer = done)));
    mockFetch.mockResolvedValueOnce(reply(text("new")));
    const read = c.refresh();
    await settle();
    FakeEventSource.last.handlers["flag-changed"]({ data: "{}" });
    answer(reply(text("old")));
    await read;
    await settle();
    expect(c.getString("title")).toBe("new");
  });

  it("reports a failed read as an event, not as an unhandled rejection", async () => {
    mockFetch.mockResolvedValueOnce(reply(text("one")));
    const c = await start({ streaming: true });
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const onError = vi.fn();
    c.on("error", onError);
    mockFetch.mockRejectedValue(new Error("offline"));
    FakeEventSource.last.handlers["flag-changed"]({ data: "{}" });
    await settle();
    process.off("unhandledRejection", unhandled);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(unhandled).not.toHaveBeenCalled();
    expect(c.getString("title")).toBe("one");
  });
});
