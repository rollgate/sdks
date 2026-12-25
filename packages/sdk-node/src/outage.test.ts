/** Real HTTP and the real eventsource package against a local server: refused streams, failed polls, typed values. */
import * as http from "node:http";
import { AddressInfo } from "node:net";
import { execFile } from "node:child_process";
import * as path from "node:path";
import { RollgateClient, RollgateConfig } from "./index";

type Rule = Record<string, unknown>;
let on: boolean,
  theme: string,
  refuse: number,
  streams: http.ServerResponse[],
  hits: string[],
  broken: boolean,
  slow: number;
let server: http.Server,
  client: RollgateClient | undefined,
  logs: jest.SpyInstance[];

const rules = (): Record<string, Rule> => ({
  live: {
    id: "1",
    key: "live",
    type: "boolean",
    enabled: on,
    rollout: 100,
    targetUsers: ["vip"],
    defaultValue: false,
  },
  theme: {
    id: "2",
    key: "theme",
    type: "string",
    enabled: true,
    rollout: 100,
    defaultValue: theme,
  },
});
const push = (event: string, data: unknown) =>
  streams.forEach((s) =>
    s.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
  );
const until = async (what: string, ok: () => boolean, ms = 4000) => {
  for (
    const end = Date.now() + ms;
    !ok();
    await new Promise((r) => setTimeout(r, 10))
  )
    if (Date.now() > end) throw new Error(`never: ${what}`);
};

beforeEach(async () => {
  [on, theme, refuse, streams, hits, broken, slow] = [
    false,
    "dark",
    0,
    [],
    [],
    false,
    0,
  ];
  logs = (["warn", "error"] as const).map((m) =>
    jest.spyOn(console, m).mockImplementation(),
  );
  server = http.createServer((req, res): unknown => {
    const url = new URL(req.url!, "http://x"),
      what = url.pathname.split("/").pop()!;
    if (req.method === "GET") hits.push(what);
    if (what === "stream") {
      if (refuse) return res.writeHead(refuse).end("no");
      res.writeHead(200, { "content-type": "text/event-stream" });
      streams.push(res);
      if (url.searchParams.get("token")!.includes("_server_"))
        push("rules-full", { version: "1", flags: rules() });
      return undefined;
    }
    if (broken) return req.socket.destroy();
    res.setHeader("content-type", "application/json");
    if (what === "rules")
      return res.end(JSON.stringify({ version: "1", flags: rules() }));
    if (what !== "flags") return res.end("{}");
    const user = url.searchParams.get("user_id") ?? "";
    const etag = JSON.stringify(`${on}${theme}${user}`).replace(/\\?"/g, '"');
    if (req.headers["if-none-match"] === etag) return res.writeHead(304).end();
    res.setHeader("etag", etag);
    const body = JSON.stringify({
      flags: { live: on, theme: true },
      values: {
        live: { type: "boolean", value: on, enabled: on },
        theme: {
          type: "string",
          value: theme + user,
          enabled: true,
          reason: { kind: "FALLTHROUGH" },
        },
        off: { type: "string", value: "hidden", enabled: false },
        size: { type: "number", value: 7, enabled: true },
        conf: { type: "json", value: { a: 1 }, enabled: true },
      },
    });
    const late = user ? 0 : slow; // only the reads for nobody in particular
    return setTimeout(() => res.end(body), late);
  });
  await new Promise<void>((r) => server.listen(0, r));
});
afterEach(async () => {
  await client?.close().catch(() => {});
  client = undefined;
  streams.forEach((s) => s.destroy());
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  logs.forEach((l) => l.mockRestore());
});
const base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const start = async (
  config: Partial<RollgateConfig> = {},
  streamRetryMs = 30_000,
) => {
  (RollgateClient as unknown as { streamRetryMs: number }).streamRetryMs =
    streamRetryMs;
  client = new RollgateClient({
    apiKey: "rg_server_x",
    baseUrl: base(),
    refreshInterval: 60,
    retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1, jitterFactor: 0 },
    ...config,
  });
  await client.init();
  return client;
};

describe("a failed background refresh", () => {
  // Jest catches unhandled rejections itself: only a real process shows whether the app dies
  it("does not end the process of an app without an error listener", async () => {
    const bundle = path.join(__dirname, "../dist/index.js");
    const code = `const { RollgateClient } = require(${JSON.stringify(bundle)});
      const c = new RollgateClient({ apiKey: "rg_server_x", baseUrl: "${base()}", refreshInterval: 50, retry: { maxRetries: 0 } });
      c.init().then(() => { console.log("ready"); setTimeout(() => { console.log("alive", c.isEnabled("live", false)); process.exit(0); }, 900); });`;
    on = true;
    const out = await new Promise<{ code: unknown; text: string }>(
      (resolve) => {
        const p = execFile(process.execPath, ["-e", code], (err, stdout) =>
          resolve({ code: err ? err.code : 0, text: stdout }),
        );
        p.stdout!.on(
          "data",
          (d) => String(d).includes("ready") && (broken = true),
        );
      },
    );
    expect(out).toEqual({
      code: 0,
      text: expect.stringContaining("alive true"),
    });
  });

  it("still reaches the listener, and a listener that throws is only logged", async () => {
    const c = await start();
    const seen = jest.fn(() => {
      throw new Error("listener bug");
    });
    c.on("error", seen);
    broken = true;
    await until("two errors", () => seen.mock.calls.length >= 2);
    expect(logs[1].mock.calls.flat().map(String).join()).toContain(
      "listener bug",
    );
  });

  it("still makes init() reject without a listener, as before", async () => {
    broken = true;
    await expect(start()).rejects.toThrow();
  });
});

describe("a refused stream", () => {
  it("falls back to polling, and per-request targeting keeps working", async () => {
    refuse = 429;
    const c = await start({ enableStreaming: true });
    await until(
      "rules polled",
      () => hits.includes("rules") && c.isClientSideEvaluation(),
    );
    expect(c.isEnabled("live", true)).toBe(false);
    on = true;
    await until("change seen", () => c.isEnabled("live", false));
    expect(logs[0].mock.calls.flat().join()).toContain("polling");
  });

  it("polls the flags with a client key, which may not read the rules", async () => {
    refuse = 429;
    const c = await start({ enableStreaming: true, apiKey: "rg_client_x" });
    on = true;
    await until("change seen", () => c.isEnabled("live", false));
    on = false;
    await until("change back", () => !c.isEnabled("live", true));
    expect(hits).not.toContain("rules");
  });

  it("goes back to the stream when it is accepted, and stops polling", async () => {
    refuse = 503;
    const random = jest.spyOn(Math, "random").mockReturnValue(0);
    const c = await start({ enableStreaming: true }, 40);
    await until("polling", () => hits.includes("rules"));
    refuse = 0;
    await until("stream open", () => streams.length === 1);
    random.mockRestore();
    await new Promise((r) => setTimeout(r, 100));
    const polls = hits.filter((h) => h === "rules").length;
    on = true;
    push("rules-full", { version: "2", flags: rules() });
    await until("pushed change", () => c.isEnabled("live", false));
    await new Promise((r) => setTimeout(r, 250));
    expect(hits.filter((h) => h === "rules").length).toBe(polls);
    expect(streams).toHaveLength(1);
  });

  it("leaves nothing running after close()", async () => {
    refuse = 429;
    const c = await start({ enableStreaming: true }, 40);
    await until("polling", () => hits.includes("rules"));
    await c.close();
    const before = hits.length;
    await new Promise((r) => setTimeout(r, 300));
    expect(hits.length).toBeLessThanOrEqual(before + 1); // one may have been on its way
  });
});

describe("a refresh in flight", () => {
  it("is followed by one more read when a change is pushed", async () => {
    const c = await start({ enableStreaming: true });
    await until("rules", () => c.isClientSideEvaluation());
    await c.refresh();
    slow = 150;
    on = true; // a new ETag: the read gets a body
    const old = c.refresh(); // answered with the value of before the push
    await new Promise((r) => setTimeout(r, 50));
    theme = "light";
    push("rules-full", { version: "2", flags: rules() });
    await old;
    await until("new value", () => c.getString("theme", "none") === "light");
  });

  it("does not overwrite the flags of the next user", async () => {
    const c = await start({ refreshInterval: 0 });
    slow = 150;
    on = true; // a new ETag: the old read gets a body
    const old = c.refresh();
    await c.identify({ id: "-ann" });
    await old;
    expect(c.getString("theme", "none")).toBe("dark-ann");
  });

  it("does not undo a change pushed meanwhile", async () => {
    const c = await start({ enableStreaming: true, refreshInterval: 0 });
    await until("rules", () => c.isClientSideEvaluation());
    slow = 150;
    theme = "light"; // a new ETag: the read gets a body, with live still off
    const old = c.refresh();
    await new Promise((r) => setTimeout(r, 50));
    on = true;
    push("rules-full", { version: "2", flags: rules() });
    await old;
    expect(c.getAllFlags().live).toBe(true);
  });
});

describe("while the API fails and the stream works", () => {
  const live = async (config: Partial<RollgateConfig> = {}) => {
    const c = await start({
      enableStreaming: true,
      refreshInterval: 0,
      ...config,
    });
    c.on("error", () => {});
    await until("stream", () => streams.length === 1);
    return c;
  };
  const changes = (c: RollgateClient) => {
    const seen: unknown[] = [];
    c.on("flag-changed", (key, value) => seen.push([key, value]));
    return seen;
  };

  it("a pushed kill switch is not undone by the failed read", async () => {
    on = true;
    const c = await live();
    await until("rules", () => c.isClientSideEvaluation());
    await c.refresh();
    const seen = changes(c);
    broken = true;
    on = false;
    const off = rules();
    off.theme.enabled = false;
    push("rules-full", { version: "2", flags: off });
    await until("failed read", () => logs[1].mock.calls.length > 0);
    await new Promise((r) => setTimeout(r, 50));
    expect(c.getAllFlags()).toEqual({ live: false, theme: false });
    expect(c.getString("theme", "none")).toBe("none");
    expect(seen).toEqual([
      ["live", false],
      ["theme", false],
    ]);
  });

  it("identify() keeps what the rules say of the new user", async () => {
    const c = await live();
    await until("rules", () => c.isClientSideEvaluation());
    await c.identify({ id: "vip" });
    expect(c.getAllFlags().live).toBe(false);
    on = true;
    const only = rules();
    (only.live as Rule).rollout = 0;
    push("rules-full", { version: "2", flags: only });
    await until("target", () => c.getAllFlags().live === true);
    await c.refresh();
    broken = true;
    await c.identify({ id: "other" });
    expect(c.getAllFlags().live).toBe(false);
  });

  it("the same user object, changed, does not keep its old values", async () => {
    const user = { id: "ann", attributes: { plan: "pro" } };
    client = undefined;
    const c = await live();
    await c.identify(user);
    expect(c.getString("theme", "none")).toBe("darkann");
    broken = true;
    user.id = "bob";
    await c.identify(user);
    expect(c.getString("theme", "none")).toBe("none");
  });

  it("close() resolves with telemetry still to send, and before init() ends", async () => {
    const c = await live();
    c.isEnabled("live");
    c.track({ flagKey: "live", eventName: "x", userId: "u" });
    broken = true;
    await expect(c.close()).resolves.toBeUndefined();

    broken = false;
    slow = 100;
    const early = new RollgateClient({
      apiKey: "rg_server_x",
      baseUrl: base(),
      refreshInterval: 30,
    });
    const init = early.init();
    await new Promise((r) => setTimeout(r, 30));
    await early.close();
    await init;
    const before = hits.length;
    await new Promise((r) => setTimeout(r, 200));
    expect(hits.length).toBe(before);
  });
});

describe("changes the flags read alone would miss", () => {
  it("a deleted flag gives the default", async () => {
    const c = await start({ enableStreaming: true });
    await until("rules", () => c.isClientSideEvaluation());
    const { live } = rules();
    push("rules-full", { version: "2", flags: { live } });
    await until("default", () => c.getString("theme", "none") === "none");
  });

  it("client key: typed values are read again whenever the stream opens", async () => {
    const c = await start({ enableStreaming: true, apiKey: "rg_client_x" });
    await until("stream", () => streams.length === 1);
    theme = "light"; // changed between the first read and the stream
    push("init", { flags: { live: false, theme: true } });
    await until("new value", () => c.getString("theme", "none") === "light");
    theme = "blue";
    push("init", { flags: { live: false, theme: true } });
    await until("newer value", () => c.getString("theme", "none") === "blue");
  });

  it("two init() with a refused stream leave no attempt pending after close()", async () => {
    refuse = 429;
    const c = await start({ enableStreaming: true, refreshInterval: 0 }, 150);
    await c.init();
    await until(
      "two refusals",
      () => hits.filter((h) => h === "stream").length === 2,
    );
    await new Promise((r) => setTimeout(r, 40));
    await c.close();
    refuse = 0;
    await new Promise((r) => setTimeout(r, 400));
    expect(streams).toHaveLength(0);
  });

  it("client key: the second of two close changes is not lost", async () => {
    const c = await start({ enableStreaming: true, apiKey: "rg_client_x" });
    await until("stream", () => streams.length === 1);
    slow = 150;
    on = true;
    push("flag-changed", { key: "live" });
    await new Promise((r) => setTimeout(r, 60));
    on = false;
    theme = "light";
    push("flag-changed", { key: "live" });
    await until("last change", () => c.getString("theme", "none") === "light");
    expect(c.isEnabled("live", true)).toBe(false);
  });

  it("a context gets the client's value only when it is exactly that user", async () => {
    const c = await start();
    await c.identify({ id: "ann", attributes: { plan: "pro" } });
    expect(c.getString("theme", "none", { userId: "ann" })).toBe("none");
    await c.identify({ id: "ann" });
    expect(c.getString("theme", "none", { userId: "ann" })).toBe("darkann");
  });

  it("two init() on one client leave no stream open after close()", async () => {
    const c = await start({ enableStreaming: true });
    await c.init();
    await until("both streams", () => streams.length === 2);
    await c.close();
    await until("closed", () => streams.every((s) => s.destroyed));
  });
});

describe.each([false, true])(
  "typed values, streaming %s",
  (enableStreaming) => {
    it("returns the value, or the default when it is off, missing or of another type", async () => {
      const c = await start({ enableStreaming });
      expect(c.getString("theme", "none")).toBe("dark");
      expect(c.getNumber("size", 1)).toBe(7);
      expect(c.getJSON("conf", {})).toEqual({ a: 1 });
      expect(c.getValueDetail("theme", "none")).toMatchObject({
        value: "dark",
        reason: { kind: "FALLTHROUGH" },
      });
      expect(c.getString("off", "none")).toBe("none");
      expect(c.getString("missing", "none")).toBe("none");
      expect(c.getString("size", "none")).toBe("none");
      expect(c.getString("live", "none")).toBe("none");
    });

    it("follows a change", async () => {
      const c = await start({ enableStreaming });
      if (enableStreaming)
        await until("rules", () => c.isClientSideEvaluation());
      theme = "light";
      push("rules-full", { version: "2", flags: rules() });
      await until("new value", () => c.getString("theme", "none") === "light");
    });

    it("identify() during a refresh does not settle for the previous user's answer", async () => {
      const c = await start({ enableStreaming, refreshInterval: 0 });
      if (enableStreaming)
        await until("rules", () => c.isClientSideEvaluation());
      const old = c.refresh();
      await c.identify({ id: "-ann" });
      await old;
      expect(c.getString("theme", "none")).toBe("dark-ann");
    });

    it("never returns the value of another user", async () => {
      const c = await start({ enableStreaming });
      expect(c.getString("theme", "none", { userId: "someone" })).toBe("none");
      if (enableStreaming)
        await until("rules", () => c.isClientSideEvaluation());
      const done = c.identify({ id: "-ann" });
      expect(c.getString("theme", "none")).toBe("none");
      await done;
      expect(c.getString("theme", "none")).toBe("dark-ann");
      await c.reset();
      expect(c.getString("theme", "none")).toBe("dark");
    });
  },
);
