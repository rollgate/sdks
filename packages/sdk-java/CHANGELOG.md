# Changelog

## 1.2.5 (2026-12-28)

- Fix: targeting rules and segments on email or on a custom attribute did not work, because flags were requested with the user ID only. Email and attributes now go with every flags request, in the `X-User-Context` header. **Up to now they never left your process**: pass only what your rules need.
- Check the flags that have such rules before upgrading: they now follow them. A rule on an attribute starts to match, and an "is not set" rule stops matching users who have the attribute.
- Up to about 5 KB of strings, numbers and booleans fit. Above that, or when the attributes cannot be written as JSON, a warning is logged (`java.util.logging`) and only the user ID is sent, as before.

## 1.2.4 (2026-12-22)

- Fix: `setEnableStreaming(true)` now opens the stream. Up to 1.2.3 the option was accepted and ignored, and flags only followed the polling interval. When the server announces a change the SDK reads the flags again from the API. Polling keeps running next to the stream, so unless `setRefreshInterval` is zero it also covers a stream that is down or refused.
- Fix: a flags response cut short no longer hides a change. Its ETag was kept even though its flags were never applied, so the next request got a 304.
- Fix: when flags requests overlap, an answer to an older request can no longer overwrite a newer one.
- Fix: `SSEClient` drops a connection that has been silent for 75 seconds, waits before reconnecting when the server ends the stream, and sends the API key in the `Authorization` header instead of the URL.

## 1.2.3 (2026-03-17)

- Fix: restore V1 flag format compatibility for production API alignment (incorrect: see the note below)
- Note (2026-11-02): Between this release and 2026-11-02 the hosted API returned a different response shape for `GET /api/v1/sdk/flags`, and this SDK could not read it: every flag read as disabled. The API was fixed server-side on 2026-11-02 and now returns the format this release expects: if you are on 1.2.3, no upgrade is needed.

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
- `flushEvents()` to manually send pending events
- `EventCollector.TrackEventOptions` with fluent builder: `.variationId()`, `.value()`, `.metadata()`
- Configurable flush interval and buffer size via `EventCollector` constructor
- Events re-buffered on flush failure for reliability
- Thread-safe event buffering with `ScheduledExecutorService`
- Daemon thread for background flushing (does not prevent JVM shutdown)
- Best-effort final flush on `close()`

## 1.0.0

- Initial stable release
- Feature flag evaluation with user targeting and percentage rollout
- `isEnabled()` and `isEnabledDetail()` with evaluation reasons
- `UserContext` builder pattern with custom attributes
- In-memory caching with TTL and stale-while-revalidate
- Circuit breaker with configurable failure threshold and recovery
- Retry with exponential backoff and jitter
- Request deduplication to prevent duplicate concurrent requests
- ETag support for efficient 304 Not Modified responses
- SSE streaming for real-time flag updates
- `AutoCloseable` support (try-with-resources)
- Full thread safety
