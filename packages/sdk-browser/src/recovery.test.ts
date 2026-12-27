/**
 * What the client does after a failed read or a refused stream. fetch and EventSource
 * are fakes: the real browser behaviour (readyState 2 on a 429) is not covered here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createClient,
  type RollgateBrowserClient,
  type RollgateOptions,
} from "./index";

const reply = (on: boolean) => ({
  ok: true,
  status: 200,
  headers: { get: () => null },
  json: async () => ({
    flags: { f: on },
    values: { f: { type: "boolean", value: on, enabled: on } },
  }),
});
const offline = () => Promise.reject(new TypeError("Failed to fetch"));
const mockFetch = vi.fn();
const unhandled = vi.fn();
const POLL = 1000;

class FakeEventSource {
  static all: FakeEventSource[] = [];
  static last = () => FakeEventSource.all[FakeEventSource.all.length - 1];
  readyState = 0;
  handlers: Record<string, (e: { data: string }) => void> = {};
  onerror: (() => void) | null = null;
  constructor() {
    FakeEventSource.all.push(this);
  }
  addEventListener(name: string, fn: (e: { data: string }) => void) {
    this.handlers[name] = fn;
  }
  close() {
    this.readyState = 2;
  }
  open(on: boolean) {
    this.readyState = 1;
    this.handlers.open?.({ data: "" });
    this.handlers.init({ data: JSON.stringify({ flags: { f: on } }) });
  }
  fail(readyState: number) {
    this.readyState = readyState;
    this.onerror?.();
  }
}

let client: RollgateBrowserClient;
const create = (options: RollgateOptions = {}) => {
  client = createClient(
    "key",
    { id: "a" },
    {
      refreshInterval: POLL,
      retry: { maxRetries: 0 },
      telemetry: { enabled: false },
      ...options,
    },
  );
  return client;
};
const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const reads = () => mockFetch.mock.calls.length;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  FakeEventSource.all = [];
  mockFetch.mockReset().mockImplementation(async () => reply(true));
  unhandled.mockReset();
  process.on("unhandledRejection", unhandled);
  vi.stubGlobal("fetch", mockFetch);
  vi.stubGlobal("EventSource", FakeEventSource);
});
afterEach(async () => {
  client.close();
  vi.useRealTimers();
  await new Promise((done) => setTimeout(done, 5));
  process.off("unhandledRejection", unhandled);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  expect(unhandled).not.toHaveBeenCalled();
});

describe("after a failed first read", () => {
  it("rejects, keeps polling, and becomes ready once at the first success", async () => {
    mockFetch.mockImplementation(offline);
    const c = create();
    const ready = vi.fn();
    c.on("ready", ready);
    await expect(c.init()).rejects.toThrow();
    await pass(POLL);
    expect(c.isReady()).toBe(false);
    mockFetch.mockImplementation(async () => reply(true));
    await pass(POLL);
    expect(c.isReady()).toBe(true);
    expect(c.isEnabled("f")).toBe(true);
    await expect(c.init()).resolves.toBeUndefined();
    await pass(POLL);
    expect(ready).toHaveBeenCalledTimes(1);
    expect(reads()).toBe(4);
  });

  it("does not leave an unhandled rejection when nobody waits", async () => {
    mockFetch.mockImplementation(offline);
    create();
    await pass(POLL * 2); // The check is in afterEach
    expect(reads()).toBe(3);
  });

  it("with initCanFail is ready at once, and the flags arrive with a poll", async () => {
    mockFetch.mockImplementationOnce(offline);
    const c = create({ initCanFail: true });
    const ready = vi.fn();
    c.on("ready", ready);
    await c.init();
    expect(c.isEnabled("f")).toBe(false);
    await pass(POLL);
    expect(c.isEnabled("f")).toBe(true);
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it("does not poll with refreshInterval 0, and recovers with refresh()", async () => {
    mockFetch.mockImplementationOnce(offline);
    const c = create({ refreshInterval: 0 });
    await pass(60_000);
    expect(reads()).toBe(1);
    await c.refresh();
    expect(c.isReady()).toBe(true);
    expect(c.isEnabled("f")).toBe(true);
  });

  it("with streaming, opens the stream and polls only until a read succeeds", async () => {
    mockFetch.mockImplementation(offline);
    const c = create({ streaming: true });
    await pass();
    FakeEventSource.last().open(true);
    await pass();
    expect(c.isReady()).toBe(false);
    mockFetch.mockImplementation(async () => reply(true));
    await pass(POLL);
    expect(c.isEnabled("f")).toBe(true);
    const sent = reads();
    await pass(POLL * 5);
    expect(reads()).toBe(sent);
  });

  it("with streaming, reads when init has no flags to show", async () => {
    mockFetch.mockImplementationOnce(offline);
    const c = create({ streaming: true, refreshInterval: 0 });
    await pass();
    const source = FakeEventSource.last();
    source.handlers.init({ data: JSON.stringify({ flags: {} }) });
    await pass();
    expect(c.isReady()).toBe(true);
  });
});

it("with streaming, polls after identify() only until the new user is read", async () => {
  const c = create({ streaming: true });
  await c.init();
  mockFetch.mockImplementation(offline);
  await expect(c.identify({ id: "b" })).rejects.toThrow();
  mockFetch.mockImplementation(async () => reply(false));
  await pass(POLL);
  expect(c.isEnabled("f")).toBe(false);
  const sent = reads();
  await pass(POLL * 5);
  expect(reads()).toBe(sent);
});

describe("events", () => {
  it("emits flags-fetched when the stream's init says it all, without a read", async () => {
    const c = create({ streaming: true });
    await c.init();
    const fetched = vi.fn();
    c.on("flags-fetched", fetched);
    FakeEventSource.last().open(false);
    await pass();
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(reads()).toBe(1);
  });

  it("answers with the flags already in the first flags-updated", async () => {
    const c = create();
    const seen: boolean[] = [];
    c.on("flags-updated", () => seen.push(c.isEnabled("f")));
    await c.init();
    expect(seen).toEqual([true]);
  });

  it("emits flags-fetched after each successful read, a 304 included, and not after a failure", async () => {
    const c = create();
    const fetched = vi.fn();
    c.on("flags-fetched", fetched);
    await c.init();
    expect(fetched).toHaveBeenCalledTimes(1);
    mockFetch.mockImplementation(offline);
    await pass(POLL);
    expect(fetched).toHaveBeenCalledTimes(1);
    mockFetch.mockImplementation(async () => ({ ok: false, status: 304 }));
    await pass(POLL);
    expect(fetched).toHaveBeenCalledTimes(2);
  });
});

it("does not emit flags-fetched for a read that the open circuit skips", async () => {
  const c = create({ circuitBreaker: { failureThreshold: 1 } });
  await c.init();
  mockFetch.mockImplementation(offline);
  await pass(POLL);
  const sent = reads();
  const fetched = vi.fn();
  c.on("flags-fetched", fetched);
  await c.refresh();
  expect(reads()).toBe(sent);
  expect(fetched).not.toHaveBeenCalled();
});

describe("close() during the first read", () => {
  it("reads nothing when it comes at once, and init() does not hang", async () => {
    const c = create();
    c.close();
    await c.init();
    await pass(POLL * 2);
    expect(reads()).toBe(0);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1); // init()'s own timeout
  });

  for (const streaming of [false, true]) {
    for (const outcome of ["succeeds", "fails"]) {
      it(`starts nothing when it ${outcome}, streaming ${streaming}`, async () => {
        let settle = () => {};
        mockFetch.mockImplementation(
          () =>
            new Promise((resolve, reject) => {
              settle = () =>
                outcome === "fails"
                  ? reject(new TypeError("Failed to fetch"))
                  : resolve(reply(true));
            }),
        );
        const c = create({ streaming, telemetry: { enabled: true } });
        await pass();
        c.close();
        settle();
        await pass();
        expect(vi.getTimerCount()).toBe(0);
        expect(reads()).toBe(1);
        expect(FakeEventSource.all).toHaveLength(0);
      });
    }
  }
});

describe("close()", () => {
  it("ends the attempts of a read that is being retried", async () => {
    mockFetch.mockImplementation(async () => ({
      ok: false,
      status: 503,
      json: async () => ({}),
    }));
    const c = create({ retry: { maxRetries: 3 } });
    await pass(150);
    expect(reads()).toBe(2); // The retries are on
    c.close();
    await pass(60_000);
    expect(reads()).toBe(2);
  });

  it("closes the stream", async () => {
    const c = create({ streaming: true });
    await c.init();
    FakeEventSource.last().open(true);
    c.close();
    expect(FakeEventSource.last().readyState).toBe(2);
  });
});

describe("streaming that cannot start", () => {
  const cases: Array<[string, RollgateOptions, boolean]> = [
    ["without EventSource", {}, true],
    ["without EventSource, first read failed", {}, false],
    ["with a wrong sseUrl", { sseUrl: "not a url" }, true],
  ];
  it.each(cases)("%s logs it and polls", async (name, options, firstReadOk) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    if (name.startsWith("without")) {
      vi.stubGlobal("EventSource", undefined);
    }
    if (!firstReadOk) {
      mockFetch.mockImplementationOnce(offline);
    }
    const c = create({ streaming: true, ...options });
    await pass();
    expect(log).toHaveBeenCalledTimes(1);
    mockFetch.mockImplementation(async () => reply(false));
    await pass(POLL * 2);
    expect(reads()).toBe(3);
    expect(c.isReady()).toBe(true);
    expect(c.isEnabled("f")).toBe(false);
  });
});

describe("a refused stream", () => {
  it("is replaced by polling, tried again, and takes over when it opens", async () => {
    const c = create({ streaming: true });
    await c.init();
    FakeEventSource.last().fail(2);
    expect(reads()).toBe(1);
    mockFetch.mockImplementation(async () => reply(false));
    await pass(POLL);
    expect(c.isEnabled("f")).toBe(false);
    expect(FakeEventSource.all).toHaveLength(1);
    await pass(36_000);
    expect(FakeEventSource.all).toHaveLength(2);
    FakeEventSource.last().open(false);
    await pass();
    const sent = reads();
    await pass(POLL * 5);
    expect(reads()).toBe(sent);
  });

  it("is tried less and less often, and starts over after it opens", async () => {
    create({ streaming: true, refreshInterval: 0 });
    vi.spyOn(Math, "random").mockReturnValue(0);
    await pass();
    for (const wait of [30, 60, 120, 240, 300, 300]) {
      const before = FakeEventSource.all.length;
      FakeEventSource.last().fail(2);
      await pass(wait * 1000 - 1);
      expect(FakeEventSource.all).toHaveLength(before);
      await pass(1);
      expect(FakeEventSource.all).toHaveLength(before + 1);
    }
    FakeEventSource.last().open(true);
    const before = FakeEventSource.all.length;
    FakeEventSource.last().fail(2);
    await pass(30_000);
    expect(FakeEventSource.all).toHaveLength(before + 1);
  });

  it("is left to the browser when only the connection dropped", async () => {
    const c = create({ streaming: true });
    await c.init();
    FakeEventSource.last().fail(0);
    await pass(60_000);
    expect(FakeEventSource.all).toHaveLength(1);
    expect(reads()).toBe(1);
  });

  it("is not tried again after close()", async () => {
    const c = create({ streaming: true });
    await c.init();
    FakeEventSource.last().fail(2);
    c.close();
    await pass(60_000);
    expect(FakeEventSource.all).toHaveLength(1);
    expect(reads()).toBe(1);
  });
});
