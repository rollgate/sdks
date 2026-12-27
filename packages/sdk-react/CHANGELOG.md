# Changelog

## 1.3.1 (2026-12-27)

- Fix: `isError` stayed true after a failed read even when the next ones succeeded. It now returns to false at the first successful read
- Fix: in StrictMode, the client closed by React kept polling, and its failure could set `isError` on the one in use
- Includes the fixes of sdk-browser 1.3.1: the flags are read again when the first read fails or the stream is refused

## 1.3.0 (2026-12-27)

- New: `useFlagValue()` reads string, number, JSON and boolean flags. `useRollgate()` also returns `getValue`
- Includes the fixes of sdk-browser 1.3.0, among them: changing the `user` prop during a read kept the flags of the previous user

## 1.2.3 (2026-03-17)

- Updated sdk-browser dependency to 1.2.3

## 1.2.2 (2026-03-16)

- Fix: update documentation links in README to use absolute URLs
- Fix: update repository URLs from private repo to public `rollgate/sdks`

## 1.2.1 (2026-02-18)

- Fix: align SDK API surface with official documentation

## 1.2.0 (2026-02-17)

- Evaluation stats telemetry via sdk-browser dependency update

## 1.1.0

- Event tracking: `track()` for A/B testing conversion events
- Event batching with automatic flush (30s default, 100 max buffer)
- Manual `flush()` to send pending events immediately
- Re-export `TrackEventOptions` type from sdk-browser

## 1.0.0

- Initial stable release
- `RollgateProvider` component for React Context
- `useFlag` hook for single flag evaluation
- `useFlags` hook for multiple flags evaluation
- `useFlagDetail` hook for flag value with evaluation reason
- `useRollgate` hook for full context access (identify, reset, refresh, metrics)
- `useMetrics` hook for SDK metrics
- `Feature` component for declarative conditional rendering
- Real-time flag updates via SSE streaming
- Polling mode with configurable refresh interval
- User identification and targeting
- Circuit breaker, retry, and caching via sdk-browser
- Full TypeScript support
