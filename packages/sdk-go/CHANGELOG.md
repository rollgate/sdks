# Changelog

## 1.2.6 (2026-12-28)

- Fix: targeting rules and segments on email or on a custom attribute did not work, because flags were requested with the user ID only. Email and attributes now go with every flags request, in the `X-User-Context` header. Up to now they were sent to an endpoint that does not exist.
- Check the flags that have such rules before upgrading: they now follow them. A rule on an attribute starts to match, and an "is not set" rule stops matching users who have the attribute.
- Up to about 5 KB of strings, numbers and booleans fit. Above that, or when the attributes cannot be written as JSON, a warning goes to `Config.Logger` and only the user ID is sent, as before.
- `Identify` copies the user: call it again after changing its attributes.
- `Identify` and `Reset` no longer make an extra request to an endpoint that does not exist.

## 1.2.5 (2026-12-23)

- Fix: with streaming on, a refetch asked by the stream no longer goes through the circuit breaker. After a server outage an open circuit could keep a change unseen for up to a minute with the default settings, and failed refetches could open the circuit for other requests. These refetches keep their own backoff (1 s up to 30 s); one that succeeds closes an open circuit.

## 1.2.4 (2026-12-21)

- Fix: with `EnableStreaming`, flag changes made in the dashboard never reached the client. The SDK now refetches the flags when the server announces a change (`flag-changed`) and on every stream (re)connect, so values are evaluated exactly as in polling mode.
- Fix: the stream no longer uses the context passed to `Init`: an `Init` context with a deadline used to end the stream when it expired. `Close` now stops the stream.
- Fix: while the stream is down (refused, cut, reconnecting) the client falls back to polling at `RefreshInterval`. Polling pauses again once the stream is back.
- Fix: a stream that stays silent for 75 s (the server sends a keepalive every 30 s) is dropped and reopened, instead of looking connected forever.
- Fix: a refetch that fails after a change is retried with backoff (1 s up to 30 s).
- Fix: a slow response that started before a newer one can no longer overwrite the newer values, a `304 Not Modified` is no longer taken as confirming values the client no longer holds, and the cache fallback after a failed fetch no longer replaces values fetched since.
- Fix: stream lines larger than 64 KiB (projects with many flags or rules) no longer break the stream.
- Fix: `Close` is safe to call more than once. With `EnableStreaming`, `Init` after `Close` returns `ErrClientClosed` instead of opening a stream nothing could stop, and a second `Init` no longer opens a second stream.
- New: `SSEClient.OnRefresh` callback; `ErrClientClosed`.

## 1.2.3 (2026-03-17)

- Fix: restore V1 flag format compatibility for production API alignment (incorrect: see the note below)
- Fix: update unit test mock to return canonical V1 flag format
- Note (2026-11-02): Between this release and 2026-11-02 the hosted API returned a different response shape for `GET /api/v1/sdk/flags`, and this SDK could not read it: fetching flags failed, so evaluations fell back to cached or default values. The API was fixed server-side on 2026-11-02 and now returns the format this release expects: if you are on 1.2.3, no upgrade is needed.

## 1.2.2 (2026-03-16)

- Fix: update documentation links in README to use absolute URLs
- Fix: update repository URLs from private repo to public `rollgate/sdks`

## 1.2.1 (2026-02-18)

- Fix: align SDK API surface with official documentation

## 1.2.0 (2026-02-17)

- Evaluation stats telemetry: automatic collection of flag evaluation metrics
- Telemetry data sent alongside flag requests for server-side analytics

## 1.1.0

- Event tracking: `Track()` for A/B testing conversion events
- Event batching with automatic flush (30s default, 100 max buffer)
- `FlushEvents()` to manually send pending events
- `EventCollectorConfig` for customizing flush interval, buffer size, and enable/disable
- Events re-buffered on flush failure for reliability
- Thread-safe event buffering with goroutine-based flush loop
- Best-effort final flush on `Close()`

## 1.0.0

- Initial stable release
- Feature flag evaluation with user targeting and percentage rollout
- `IsEnabled()` and `IsEnabledDetail()` with evaluation reasons
- In-memory caching with TTL and stale-while-revalidate
- Circuit breaker with configurable failure threshold and recovery
- Retry with exponential backoff and jitter
- Request deduplication to prevent duplicate concurrent requests
- ETag support for efficient 304 Not Modified responses
- Error classification (Network, Auth, RateLimit, Server)
- User context with custom attributes for targeting
- SDK metrics: request latency, success rates, cache hit rates
- SSE streaming for real-time flag updates
- Configurable logger
- Full thread safety
