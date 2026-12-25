# Changelog

## 1.2.4 (2026-12-25)

- Fix: without an `error` listener, one failed background refresh (a network blip was enough) ended the whole Node.js process. It is now logged and the last known flags stay in use. As before, `init()` still rejects when the first fetch fails and nobody listens for `error`.
- Fix: when the server refused the stream, for example over the connection limit of the plan, the client logged "will reconnect" but never did, and its flags stayed frozen until a restart. It now polls every `refreshInterval` and tries the stream again after 30 seconds, then at growing intervals up to 5 or 6 minutes.
- Fix: `getValue`, `getString`, `getNumber`, `getJSON` and `getValueDetail` always returned the default for string, number and JSON flags. They now return the value the API evaluated for the user given to `init()` or `identify()`. **If you have such flags, check their values before upgrading: your app starts to receive them.** The default is returned when the flag is off or missing, when its value is not of the type of the default, and for a per-request context of another user, or with attributes on either side. While streaming, a changed value is read from the API right after the change: if that read and its retries fail, the last value stays until the next change or reconnection, unless the flag was turned off.
- Fix: `identify()` or `reset()` during a refresh could keep the flags of the previous user. If the read for the new user fails, boolean flags still keep the last known values, as before, unless streaming with a server key.
- Fix: with a client key and streaming, the second of two changes close together could be missed.
- Fix: `close()` no longer rejects when the last telemetry cannot be sent: it logs it and closes the rest. Called before `init()` ends, it no longer leaves polling or a stream running.
- Fix: targeting rules and segments on email or on a custom attribute did not work without streaming, because flags were requested with the user ID only. Email and attributes now go with every flags request, in the `X-User-Context` header. **Up to now they never left your process**: pass only what your rules need.
- Check the flags that have such rules before upgrading: they now follow them. A rule on an attribute starts to match, and an "is not set" rule stops matching users who have the attribute.
- Up to about 5 KB of strings, numbers and booleans fit. Above that, or when the attributes cannot be written as JSON, a warning goes to the console and only the user ID is sent, as before.
- Fix: with streaming on, rules that compare numbers (greater than, less than, and "or equal") never matched: the API calls those operators `gt`, `gte`, `lt` and `lte`, and the SDK did not know these names. A text that only starts with a number, such as a date, no longer counts as that number, as on the server.

## 1.2.3 (2026-03-17)

- Fix: restore V1 flag format compatibility for production API alignment (incorrect: see the note below)
- Fix: SSE test updates for typed flag format
- Note (2026-11-02): Between this release and 2026-11-02 the hosted API returned a different response shape for `GET /api/v1/sdk/flags`, and this SDK could not read it: every existing flag read as enabled, including disabled ones. The API was fixed server-side on 2026-11-02 and now returns the format this release expects: if you are on 1.2.3, no upgrade is needed. If you are on 1.2.2, upgrade to 1.2.3: 1.2.2 expected the previous response shape and no longer reads flags correctly.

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
- `flushEvents()` to manually flush buffered conversion events
- `getEventStats()` to inspect the event buffer
- Configurable event batching via `events` option (`flushIntervalMs`, `maxBufferSize`)
- Automatic flush on `close()` to avoid losing pending events
- `events-flush` and `events-error` client events for monitoring event delivery
- Typed values: `getValue()`, `getString()`, `getNumber()`, `getJSON()` for non-boolean flags
- `getValueDetail()` for typed values with evaluation reasons
- `isClientSideEvaluation()` and `getRulesVersion()` for debugging

## 1.0.0

- Initial stable release
- Feature flag evaluation with targeting rules and rollout percentages
- Client-side evaluation with SSE-streamed rules
- Server-side evaluation with polling
- In-memory caching with TTL and stale-while-revalidate
- Circuit breaker with configurable thresholds
- Retry with exponential backoff and jitter
- Request deduplication
- ETag-based conditional requests (304 Not Modified)
- Evaluation reasons (`OFF`, `TARGET_MATCH`, `RULE_MATCH`, `FALLTHROUGH`, `ERROR`, `UNKNOWN`)
- User context and `identify()` / `reset()` flow
- Telemetry collector for client-side evaluation analytics
- Metrics collection with Prometheus export
- Distributed tracing with W3C Trace Context
- Typed error hierarchy with category classification
