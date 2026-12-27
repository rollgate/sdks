/**
 * useFlagValue with the real sdk-browser. Only fetch is a fake.
 */
import React from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";

const mockFetch = jest.fn();
global.fetch = mockFetch as any;

import { RollgateProvider, useFlagValue, useRollgate } from "./index";

const reply = (title: string, color = "red", enabled = true) => ({
  ok: true,
  status: 200,
  headers: new Headers(),
  json: async () => ({
    flags: { title: enabled, theme: enabled },
    values: {
      title: { key: "title", type: "string", value: title, enabled },
      theme: { key: "theme", type: "json", value: { color }, enabled },
    },
  }),
});

const DEFAULT_THEME = { color: "none" };
let refresh: () => Promise<void>;
let effects: string[];

function Page() {
  // The types are part of the test: without the overloads this comparison does not compile
  const title = useFlagValue("title", "Welcome");
  const known: boolean = title === "Ciao";
  const theme = useFlagValue<{ color: string }>("theme", DEFAULT_THEME);
  const ctx = useRollgate();
  refresh = ctx.refresh;
  React.useEffect(() => {
    effects.push(theme.color);
  }, [theme]);
  return (
    <p data-testid="out">
      {title}|{theme.color}|{String(known)}|{ctx.getValue("title", "none")}
    </p>
  );
}
const app = (user = "a") => (
  <RollgateProvider apiKey="k" refreshInterval={0} user={{ id: user }}>
    <Page />
  </RollgateProvider>
);
const out = () => screen.getByTestId("out").textContent;

beforeEach(() => {
  effects = [];
  mockFetch.mockReset();
});

it("shows the default while loading, then the value, with a single read", async () => {
  mockFetch.mockImplementation(async () => reply("Ciao"));
  render(app());
  expect(out()).toBe("Welcome|none|false|none");
  await waitFor(() => expect(out()).toBe("Ciao|red|true|Ciao"));
  expect(mockFetch).toHaveBeenCalledTimes(1);
});

it("renders again when only the text changes, and keeps an equal JSON object", async () => {
  mockFetch.mockImplementation(async () => reply("one"));
  render(app());
  await waitFor(() => expect(out()).toContain("one"));
  mockFetch.mockImplementation(async () => reply("two"));
  await act(() => refresh());
  expect(out()).toContain("two|red");
  expect(effects).toEqual(["none", "red"]);
  mockFetch.mockImplementation(async () => reply("two", "blue"));
  await act(() => refresh());
  expect(effects).toEqual(["none", "red", "blue"]);
});

it("returns to the default when the flag is turned off", async () => {
  mockFetch.mockImplementation(async () => reply("one"));
  render(app());
  await waitFor(() => expect(out()).toContain("one"));
  mockFetch.mockImplementation(async () => reply("one", "red", false));
  await act(() => refresh());
  expect(out()).toBe("Welcome|none|false|none");
});

it("follows the user prop", async () => {
  mockFetch.mockImplementation(async (url: string) =>
    reply(new URL(url).searchParams.get("user_id")!),
  );
  const { rerender } = render(app("a"));
  await waitFor(() => expect(out()).toMatch(/^a\|/));
  rerender(app("b"));
  await waitFor(() => expect(out()).toMatch(/^b\|/));
});

it("throws outside the provider", () => {
  const log = jest.spyOn(console, "error").mockImplementation(() => {});
  expect(() => render(<Page />)).toThrow("within a RollgateProvider");
  log.mockRestore();
});
