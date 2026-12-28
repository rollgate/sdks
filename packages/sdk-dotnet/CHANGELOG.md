# Changelog

## 1.2.5 (2026-12-28)

- Fix: targeting rules and segments on email or on a custom attribute did not work, because flags were requested with the user ID only. Email and attributes now go with every flags request, in the `X-User-Context` header. Up to now they were sent to an endpoint that does not exist.
- Check the flags that have such rules before upgrading: they now follow them. A rule on an attribute starts to match, and an "is not set" rule stops matching users who have the attribute.
- Up to about 5 KB of strings, numbers and booleans fit. Above that, or when the attributes cannot be written as JSON, a warning goes to `System.Diagnostics.Trace` and only the user ID is sent, as before.
- `IdentifyAsync` copies the user: call it again after changing its attributes.
- `IdentifyAsync` and `ResetAsync` no longer make an extra request to an endpoint that does not exist.

## 1.2.4 (2026-12-23)

- Fix: with `EnableStreaming = true` the client ignored the server's change events, so a flag changed after startup was not seen until the stream reconnected. It now rereads the flags when the stream starts (`init`) and on every `flag-changed` event, and retries (1 s up to 30 s) if that request fails.
- Changed: with streaming on, polling (`RefreshInterval`) and the periodic sending of events and telemetry now run too; before, streaming turned them off. Set `RefreshInterval = TimeSpan.Zero` to rely on the stream alone.
- Fix: an older answer that arrives late no longer overwrites a newer one, and a truncated answer no longer hides a change behind a `304`.
- Fix: a stream that goes silent for 75 s is reopened, and a server that closes the stream at once is no longer reconnected to in a tight loop.
- Fix: calling `InitializeAsync` twice no longer leaves a second polling loop running after `Dispose`.
- Fix: `Dispose` no longer hangs when called from the UI thread of a WPF or WinForms app with events or telemetry still to send. It still waits for that last send: up to 10 s each for events and telemetry if the server does not answer.
- Security: the API key travels in the `Authorization` header of the stream request instead of the URL.
- Added: `SSEClient.OnChange`.

## 1.2.3 (2026-03-17)

- Fix: restore V1 flag format compatibility for production API alignment (incorrect: see the note below)
- Fix: restore corrupted csproj file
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
- Manual `FlushEventsAsync()` to send pending events immediately

## 1.0.0

- Initial stable release
- Feature flag evaluation with targeting and rollout
- In-memory caching with TTL
- Circuit breaker and retry with exponential backoff
- Evaluation reasons
- User context
- SSE streaming for real-time updates
- Request deduplication
- ETag support for efficient polling
