/**
 * isError after a failure, with the real sdk-browser. Only fetch is a fake.
 */
import React, { StrictMode } from "react";
import { act, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";

const mockFetch = jest.fn();
global.fetch = mockFetch as any;

import { RollgateProvider, useFlag, useRollgate } from "./index";

const reply = () => ({
  ok: true,
  status: 200,
  headers: new Headers(),
  json: async () => ({
    flags: { f: true },
    values: { f: { type: "boolean", value: true, enabled: true } },
  }),
});
const denied = () => ({
  ok: false,
  status: 403,
  headers: new Headers(),
  json: async () => ({}),
  text: async () => "{}",
});

let refresh: () => Promise<void>;
function Page() {
  const on = useFlag("f");
  const ctx = useRollgate();
  refresh = ctx.refresh;
  return (
    <p data-testid="out">{`${on}|loading ${ctx.isLoading}|error ${ctx.isError}`}</p>
  );
}
const app = (user?: { id: string }, apiKey = "k") => (
  <RollgateProvider apiKey={apiKey} refreshInterval={1000} user={user}>
    <Page />
  </RollgateProvider>
);
const out = () => screen.getByTestId("out").textContent;
const pass = (ms = 0) => act(() => jest.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  jest.useFakeTimers();
  mockFetch.mockReset().mockImplementation(async () => reply());
});
afterEach(() => {
  jest.useRealTimers();
});

it("recovers by itself when the first read fails", async () => {
  mockFetch.mockImplementationOnce(async () => denied());
  render(app());
  await pass();
  expect(out()).toBe("false|loading false|error true");
  await pass(1000);
  expect(out()).toBe("true|loading false|error false");
});

it("clears isError at the next successful poll, a 304 included", async () => {
  render(app());
  await pass();
  mockFetch.mockImplementation(async () => denied());
  await pass(1000);
  expect(out()).toBe("true|loading false|error true");
  mockFetch.mockImplementation(async () => ({
    ok: false,
    status: 304,
    headers: new Headers(),
  }));
  await pass(1000);
  expect(out()).toBe("true|loading false|error false");
});

it("in StrictMode ignores the failure of the closed client, and polls once", async () => {
  const answers: Array<(r: unknown) => void> = [];
  mockFetch.mockImplementation(() => new Promise((ok) => answers.push(ok)));
  render(<StrictMode>{app({ id: "a" })}</StrictMode>);
  await pass();
  expect(answers).toHaveLength(2);
  answers[1](reply());
  await pass();
  expect(out()).toBe("true|loading false|error false");
  answers[0](denied());
  await pass();
  expect(out()).toBe("true|loading false|error false");
  mockFetch.mockClear();
  mockFetch.mockImplementation(async () => reply());
  await pass(1000);
  expect(mockFetch).toHaveBeenCalledTimes(1);
});

it("keeps isError when the closed client succeeds and the one in use fails", async () => {
  const answers: Array<(r: unknown) => void> = [];
  mockFetch.mockImplementation(() => new Promise((ok) => answers.push(ok)));
  render(<StrictMode>{app({ id: "a" })}</StrictMode>);
  await pass();
  answers[1](denied());
  answers[0](reply());
  await pass();
  expect(out()).toBe("false|loading false|error true");
  mockFetch.mockImplementation(async () => reply());
  await act(() => refresh());
  expect(out()).toBe("true|loading false|error false");
});

it("ignores the failure of the client of the previous API key", async () => {
  const answers: Array<(r: unknown) => void> = [];
  mockFetch.mockImplementation(() => new Promise((ok) => answers.push(ok)));
  const { rerender } = render(app());
  await pass();
  rerender(app(undefined, "k2"));
  await pass();
  answers[1](reply());
  await pass();
  answers[0](denied());
  await pass();
  expect(out()).toBe("true|loading false|error false");
});
