# Changelog

## 1.2.6 (2026-12-28)

- Fix: targeting rules and segments on email or on a custom attribute did not work, because flags were requested with the user ID only. Email and attributes now go with every flags request, in the `X-User-Context` header. **Up to now they never left your process**: pass only what your rules need.
- Check the flags that have such rules before upgrading: they now follow them. A rule on an attribute starts to match, and an "is not set" rule stops matching users who have the attribute.
- Up to about 5 KB of strings, numbers and booleans fit. Above that, or when the attributes cannot be written as JSON, a warning is logged and only the user ID is sent, as before.

## 1.2.5 (2026-12-23)

- Fix: with streaming on, a refetch asked by the stream no longer goes through the circuit breaker. After a server outage an open circuit could keep a change unseen for up to a minute with the default settings, and failed refetches could open the circuit for other requests. These refetches keep their own backoff (1 s up to 30 s); one that succeeds closes an open circuit.

## 1.2.4 (2026-12-21)

- Fix: with `enable_streaming=True`, a flag change made in the dashboard switched the flag off on the client (`flag-changed` emptied the flags) and then `is_enabled` returned the rule object sent by the server instead of a bool. The SDK now ignores the payload of stream events and refetches the flags when the server announces a change (`flag-changed`) and on every stream (re)connect, so values are evaluated exactly as in polling mode.
- Fix: the stream no longer drops every few seconds. It used the request timeout (`timeout_ms`, 5 s) for reading too, while the server sends a keepalive every 30 s. Reading now times out after 75 s of silence, after which the stream is reopened.
- Fix: with streaming on, the client polls at `refresh_interval_ms` while the stream is down (refused, for example over the plan's connection limit, cut or reconnecting), and pauses polling while the stream is connected. A refused stream is retried with a growing backoff (1 s up to 30 s) instead of every second.
- Fix: a refetch that fails after a change is retried with backoff (1 s up to 30 s).
- Fix: a slow response that started before a newer one can no longer overwrite the newer values, and a `304 Not Modified` is no longer taken as confirming values the client no longer holds.

## 1.2.3 (2026-03-17)

- Fix: restore V1 flag format compatibility for production API alignment (incorrect: see the note below)
- Note (2026-11-02): Between this release and 2026-11-02 the hosted API returned a different response shape for `GET /api/v1/sdk/flags`, and this SDK could not read it: every existing flag read as enabled, including disabled ones. The API was fixed server-side on 2026-11-02 and now returns the format this release expects: if you are on 1.2.3, no upgrade is needed.

## 1.2.2 (2026-03-16)

- Fix: update documentation links in README to use absolute URLs
- Fix: update repository URLs from private repo to public `rollgate/sdks`

## 1.2.1 (2026-02-18)

- Fix: align SDK API surface with official documentation

## 1.2.0 (2026-02-17)

- Evaluation stats telemetry: automatic collection of flag evaluation metrics
- Telemetry data sent alongside flag requests for server-side analytics

## 1.1.0

- Event tracking: `track()` for A/B testing conversion events
- Event batching with automatic flush (30s default, 100 max buffer)
- `flush_events()` to manually send pending events
- `TrackEventOptions` dataclass with `flag_key`, `event_name`, `user_id`, `variation_id`, `value`, `metadata`
- `EventCollectorConfig` for customizing flush interval, buffer size, and enable/disable
- Events re-buffered on flush failure for reliability
- Async event flushing with `asyncio.Task`
- Best-effort final flush on `close()`

## 1.0.0

- Initial stable release
- Feature flag evaluation with user targeting and percentage rollout
- `is_enabled()` and `is_enabled_detail()` with evaluation reasons
- Async client with `httpx` (`async/await`)
- Context manager support (`async with`)
- In-memory caching with TTL, stale-while-revalidate, and optional file persistence
- Circuit breaker with configurable failure threshold and recovery
- Retry with exponential backoff and jitter
- Request deduplication to prevent duplicate concurrent requests
- ETag support for efficient 304 Not Modified responses
- Error classification (`AuthenticationError`, `NetworkError`, `RateLimitError`)
- Event callbacks (`on`, `off`) for `ready`, `flags_updated`, `flag_changed`, `error`
- User context with custom attributes for targeting
- SSE streaming for real-time flag updates
- Polling with configurable interval
