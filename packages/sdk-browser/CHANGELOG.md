# Changelog

## 1.3.1 (2026-12-27)

- Fix: when the first read of the flags failed, the client never read them again until the page was reloaded. Polling (or streaming) now starts anyway, and `ready` is emitted at the first successful read. `init()` still rejects, unless `initCanFail` is set
- Fix: with streaming, when the read after `identify()` or `reset()` failed, the client kept the flags of the previous user. It now polls until it reads those of the new one
- Fix: when the server refused the stream (connection limit, 5xx), the client kept the last flags for good. It now polls every `refreshInterval`, and tries the stream again after about 30 seconds, then less often, up to about every 5 minutes. Each poll counts on the requests of your plan
- Fix: a failed poll, and a failed first read that nobody awaited, left an unhandled promise rejection. They are still reported by the `error` event
- Fix: `isEnabled()` returned the default inside the `flags-updated` event of the first successful read
- Fix: a client closed during its first read kept polling, and a closed client completed the retries of a failed read
- With streaming, where `EventSource` does not exist or `sseUrl` is not valid, the client now logs the error and polls. Before, `init()` rejected
- New: the `flags-fetched` event follows each successful read, also when nothing changed

## 1.3.0 (2026-12-27)

- New: read string, number and JSON flags with `getString()`, `getNumber()`, `getJSON()`, `getValue()` and `getValueDetail()`. They return the default you pass when the flag is off or unknown, and when its value is of another type
- `flag-changed` is also emitted when only the value of a string, number or JSON flag changes. Its second argument is still the on/off state
- Fix: `identify()` or `reset()` called during a read kept the flags of the previous user until the next refresh. That answer is now dropped, and the flags of the new user are read
- Fix: with streaming and no user, a flag with a partial rollout or targeting rules read as on after each connection. It now has the state the API evaluates, as with polling
- Fix: with streaming, after `identify()` a reconnection brought back the flags of the user the stream was opened with
- With streaming, the flags are read again after a connection when the project has string, number or JSON flags, when there is no user, and after `identify()`. Each read counts on the requests of your plan
- Fix: with streaming, a change that arrived during a read could be missed until the next one

## 1.2.3 (2026-03-17)

- Fix: restore V1 flag format compatibility for production API alignment (incorrect: see the note below)
- Internal test improvements for typed flag format
- Note (2026-11-02): Between this release and 2026-11-02 the hosted API returned a different response shape for `GET /api/v1/sdk/flags`, and this SDK could not read it: every existing flag read as enabled, including disabled ones (this also applies to the React, Vue, Angular and Svelte wrappers, which use this SDK). The API was fixed server-side on 2026-11-02 and now returns the format this release expects: if you are on 1.2.3, no upgrade is needed.

## 1.2.2 (2026-03-16)

- Fix: update documentation links in README to use absolute URLs
- Fix: update repository URLs from private repo to public `rollgate/sdks`

## 1.2.1 (2026-02-18)

- Fix: align SDK API surface with official documentation

## 1.2.0 (2026-02-17)

- Evaluation stats telemetry: automatic collection of flag evaluation metrics
- Telemetry data sent alongside flag requests for server-side analytics

## 1.1.0

- Event tracking: `track()` method for A/B testing conversion events
- `flush()` to manually flush buffered conversion events
- `getEventStats()` to inspect the event buffer
- Configurable event batching via `events` option (`flushIntervalMs`, `maxBufferSize`)
- Automatic flush on `close()` (best-effort) to avoid losing pending events
- LaunchDarkly-compatible API: `boolVariation()`, `boolVariationDetail()`

## 1.0.0

- Initial stable release
- Feature flag evaluation with server-side targeting
- `createClient()` factory function with auto-initialization
- `waitForInitialization()` with configurable timeout
- `initCanFail` option for graceful degradation
- Evaluation reasons (`OFF`, `TARGET_MATCH`, `RULE_MATCH`, `FALLTHROUGH`, `ERROR`, `UNKNOWN`)
- In-memory caching with TTL and stale-while-revalidate
- Circuit breaker with configurable thresholds
- Retry with exponential backoff and jitter
- Request deduplication
- ETag-based conditional requests (304 Not Modified)
- SSE streaming for real-time flag updates
- Polling with configurable interval
- User context and `identify()` / `reset()` flow
- Typed error hierarchy with category classification
- Metrics collection
