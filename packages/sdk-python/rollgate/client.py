"""
Rollgate client for feature flag evaluation.
"""

import asyncio
import base64
import json
import logging
import time
from dataclasses import dataclass, field
from typing import Optional, Dict, Callable, Any, List

import httpx
from httpx_sse import aconnect_sse

from rollgate.cache import FlagCache, CacheConfig, DEFAULT_CACHE_CONFIG
from rollgate.circuit_breaker import (
    CircuitBreaker,
    CircuitBreakerConfig,
    CircuitOpenError,
    CircuitState,
    DEFAULT_CIRCUIT_BREAKER_CONFIG,
)
from rollgate.retry import (
    RetryConfig,
    DEFAULT_RETRY_CONFIG,
    fetch_with_retry,
)
from rollgate.errors import (
    RollgateError,
    AuthenticationError,
    NetworkError,
    RateLimitError,
    classify_error,
)
from rollgate.events import EventCollector, EventCollectorConfig, TrackEventOptions
from rollgate.reasons import (
    EvaluationReason,
    EvaluationDetail,
    EvaluationReasonKind,
    EvaluationErrorKind,
    fallthrough_reason,
    error_reason,
    unknown_reason,
)

logger = logging.getLogger("rollgate")

SSE_IDLE_TIMEOUT_S = 75.0
"""The API sends a keepalive every 30 s: a stream silent for longer is dead and is reopened."""

STREAM_RETRY_MAX_S = 30.0
"""Upper bound of the backoff between stream reconnects and between failed refreshes."""

# Stream events that mean "the flags changed, fetch them again". Their payload is
# not used: init is evaluated only for the user_id given when the stream opened,
# flag-changed carries only the key, rules-full the rules for server-side evaluation.
_REFRESH_EVENTS = ("init", "flag-changed")


def _is_running(task: Optional[asyncio.Task]) -> bool:
    return task is not None and not task.done()


@dataclass
class _FetchResult:
    """One answer of /api/v1/sdk/flags, not yet applied."""

    seq: int
    not_modified: bool
    sent_etag: Optional[str]
    etag: Optional[str] = None
    flags: Optional[Dict[str, bool]] = None
    reasons: Optional[Dict[str, EvaluationReason]] = None


@dataclass
class UserContext:
    """User context for targeting."""

    id: str
    email: Optional[str] = None
    attributes: Optional[Dict[str, Any]] = None


# Proxies in front of the API refuse header lines over 8 KiB with a 400, which would
# fail the whole request.
MAX_USER_CONTEXT_HEADER = 7000


def _encode_user_context(user: Optional[UserContext]) -> Optional[str]:
    """X-User-Context value, or None when the user_id parameter is enough.

    Raises when the user can only be sent by ID.
    """
    if user is None or not user.id or not (user.email or user.attributes):
        return None
    # The API refuses the whole context when the id or the email is not a string
    context: Dict[str, Any] = {"id": str(user.id)}
    if user.email:
        context["email"] = str(user.email)
    if user.attributes:
        context["attributes"] = user.attributes
    raw = json.dumps(context, ensure_ascii=False, allow_nan=False).encode("utf-8")
    header = base64.b64encode(raw).decode("ascii")
    if len(header) > MAX_USER_CONTEXT_HEADER:
        raise ValueError(f"{len(header)} characters once encoded, the limit is {MAX_USER_CONTEXT_HEADER}")
    return header


@dataclass
class RollgateConfig:
    """Configuration for Rollgate client."""

    api_key: str
    """API key for authentication."""

    base_url: str = "https://api.rollgate.io"
    """Base URL for the API."""

    refresh_interval_ms: int = 30000
    """Polling interval in milliseconds (default: 30s). Set to 0 to disable."""

    enable_streaming: bool = False
    """Use SSE for real-time updates (default: False)."""

    timeout_ms: int = 5000
    """Request timeout in milliseconds."""

    retry: RetryConfig = field(default_factory=lambda: DEFAULT_RETRY_CONFIG)
    """Retry configuration."""

    circuit_breaker: CircuitBreakerConfig = field(
        default_factory=lambda: DEFAULT_CIRCUIT_BREAKER_CONFIG
    )
    """Circuit breaker configuration."""

    cache: CacheConfig = field(default_factory=lambda: DEFAULT_CACHE_CONFIG)
    """Cache configuration."""


class RollgateClient:
    """
    Rollgate feature flag client.

    Example:
        ```python
        client = RollgateClient(RollgateConfig(api_key="your-api-key"))
        await client.init()

        if client.is_enabled("my-feature"):
            # Feature is enabled
            pass

        await client.close()
        ```
    """

    def __init__(self, config: RollgateConfig, http_client: Optional[httpx.AsyncClient] = None):
        """
        Initialize the Rollgate client.

        Args:
            config: Client configuration
            http_client: Optional pre-configured httpx.AsyncClient for connection reuse
        """
        self._config = config
        self._flags: Dict[str, bool] = {}
        self._flag_reasons: Dict[str, EvaluationReason] = {}
        self._initialized = False
        self._user_context: Optional[UserContext] = None
        self._warned_user: Optional[UserContext] = None
        self._circuit_breaker = CircuitBreaker(config.circuit_breaker)
        self._cache = FlagCache(config.cache)
        self._last_etag: Optional[str] = None
        self._poll_task: Optional[asyncio.Task] = None
        self._sse_task: Optional[asyncio.Task] = None
        self._refresh_task: Optional[asyncio.Task] = None
        self._refresh_wanted: Optional[asyncio.Event] = None
        self._stream_connected = False
        # Every request takes a number when sent; an answer to an earlier request than the
        # last applied one is dropped.
        self._fetch_seq = 0
        self._applied_seq = 0
        self._closing = False

        # Use provided HTTP client or create one
        if http_client:
            self._http_client = http_client
            self._owns_http_client = False
        else:
            self._http_client = httpx.AsyncClient(
                timeout=config.timeout_ms / 1000,
                limits=httpx.Limits(
                    max_connections=10,
                    max_keepalive_connections=5,
                    keepalive_expiry=5,
                ),
            )
            self._owns_http_client = True

        self._event_collector = EventCollector(
            endpoint=f"{config.base_url}/api/v1/sdk/events",
            api_key=config.api_key,
            config=EventCollectorConfig(),
            http_client=self._http_client,
        )

        from .telemetry import TelemetryCollector, TelemetryConfig as TelemetryConfigClass
        self._telemetry_collector = TelemetryCollector(
            endpoint=f"{config.base_url}/api/v1/sdk/telemetry",
            api_key=config.api_key,
            config=TelemetryConfigClass(),
            http_client=self._http_client,
        )

        # Event callbacks
        self._callbacks: Dict[str, List[Callable]] = {
            "ready": [],
            "flags_updated": [],
            "flags_stale": [],
            "flag_changed": [],
            "error": [],
            "circuit_open": [],
            "circuit_closed": [],
            "circuit_half_open": [],
        }

        # Forward circuit breaker events
        self._circuit_breaker.on("circuit_open", lambda *args: self._emit("circuit_open", *args))
        self._circuit_breaker.on("circuit_closed", lambda: self._emit("circuit_closed"))
        self._circuit_breaker.on("circuit_half_open", lambda: self._emit("circuit_half_open"))

    def on(self, event: str, callback: Callable) -> "RollgateClient":
        """
        Register an event callback.

        Args:
            event: Event name
            callback: Callback function

        Returns:
            Self for chaining
        """
        if event in self._callbacks:
            self._callbacks[event].append(callback)
        return self

    def off(self, event: str, callback: Callable) -> "RollgateClient":
        """
        Remove an event callback.

        Args:
            event: Event name
            callback: Callback function

        Returns:
            Self for chaining
        """
        if event in self._callbacks and callback in self._callbacks[event]:
            self._callbacks[event].remove(callback)
        return self

    def _emit(self, event: str, *args) -> None:
        """Emit an event to all registered callbacks."""
        for callback in self._callbacks.get(event, []):
            try:
                callback(*args)
            except Exception as e:
                logger.warning(f"Error in event callback: {e}")

    async def init(self, user: Optional[UserContext] = None) -> None:
        """
        Initialize the client and fetch initial flags.

        Args:
            user: Optional user context for targeting
        """
        self._user_context = user

        # Try to load cached flags first
        self._cache.load()
        cached = self._cache.get()
        if cached:
            self._flags = cached.flags.copy()
            if cached.stale:
                self._emit("flags_stale", self.get_all_flags())

        # Fetch fresh flags
        await self._fetch_flags()
        self._initialized = True

        # Start background refresh. With streaming, polling stays on as the fallback
        # for when the stream is down or refused (e.g. over the plan's SSE limit).
        # A second init() starts only what is not running: never a second stream or poller.
        if self._config.enable_streaming:
            if self._refresh_wanted is None:
                self._refresh_wanted = asyncio.Event()
            if not _is_running(self._refresh_task):
                self._refresh_task = asyncio.create_task(self._run_stream_refresher())
            if not _is_running(self._sse_task):
                self._sse_task = asyncio.create_task(self._start_streaming())
        if self._config.refresh_interval_ms > 0 and not _is_running(self._poll_task):
            self._poll_task = asyncio.create_task(self._start_polling())

        self._event_collector.start()
        self._telemetry_collector.start()
        self._emit("ready")

    async def _start_polling(self) -> None:
        """Start background polling for flag updates."""
        while not self._closing:
            await asyncio.sleep(self._config.refresh_interval_ms / 1000)
            if self._closing:
                break
            if self._stream_connected:
                continue
            try:
                await self._fetch_flags()
            except Exception as e:
                logger.warning(f"Polling error: {e}")

    async def _start_streaming(self) -> None:
        """Start SSE streaming for real-time updates."""
        url = f"{self._config.base_url}/api/v1/sdk/stream"
        params = {}
        if self._user_context:
            params["user_id"] = self._user_context.id

        headers = {
            "Authorization": f"Bearer {self._config.api_key}",
        }

        backoff = 1.0  # Start at 1 second (matches Go SDK)
        # The request timeout bounds connecting; reading is bounded by the idle
        # timeout, since the server only writes a keepalive every 30 s.
        timeout = httpx.Timeout(self._config.timeout_ms / 1000, read=SSE_IDLE_TIMEOUT_S)

        while not self._closing:
            try:
                async with aconnect_sse(
                    self._http_client,
                    "GET",
                    url,
                    params=params,
                    headers=headers,
                    timeout=timeout,
                ) as event_source:
                    async for event in event_source.aiter_sse():
                        if self._closing:
                            break
                        if not self._stream_connected:
                            # First event: the server accepted the stream.
                            self._stream_connected = True
                            backoff = 1.0
                        if event.event in _REFRESH_EVENTS:
                            self._request_refresh()
                self._stream_connected = False
                if not self._closing:
                    await asyncio.sleep(1.0)  # server closed the stream cleanly
            except Exception as e:
                self._stream_connected = False
                if not self._closing:
                    logger.warning(f"SSE connection error, reconnecting in {backoff}s: {e}")
                    await asyncio.sleep(backoff)
                    backoff = min(backoff * 2, STREAM_RETRY_MAX_S)

    def _request_refresh(self) -> None:
        """Ask the refresher for a fetch; requests made while one is pending coalesce."""
        if self._refresh_wanted is not None:
            self._refresh_wanted.set()

    async def _run_stream_refresher(self) -> None:
        """Fetch flags when the stream says they changed; retry a failed fetch with backoff."""
        assert self._refresh_wanted is not None
        backoff = 1.0
        while not self._closing:
            await self._refresh_wanted.wait()
            self._refresh_wanted.clear()
            if self._closing:
                break
            # Not through the circuit breaker: this loop has its own backoff, and an open
            # circuit would hide the change while polling is paused.
            if await self._fetch_flags(use_circuit=False):
                # The server answers again. With polling paused nothing else would close
                # the circuit, and identify would still be refused.
                if self._circuit_breaker.state != CircuitState.CLOSED:
                    self._circuit_breaker.force_reset()
                backoff = 1.0
                continue
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, STREAM_RETRY_MAX_S)
            self._refresh_wanted.set()

    async def _fetch_flags(self, use_circuit: bool = True) -> bool:
        """Fetch all flags from the API. Returns False if the fetch failed."""
        url = f"{self._config.base_url}/api/v1/sdk/flags"

        # Check if circuit breaker allows the request
        if use_circuit and not self._circuit_breaker.is_allowing_requests():
            logger.warning("Circuit breaker is open, using cached flags")
            self._use_cached_fallback()
            return False

        try:
            if use_circuit:
                result = await self._circuit_breaker.execute(
                    lambda: self._do_fetch_flags(url)
                )
            else:
                result = await self._do_fetch_flags(url)
        except CircuitOpenError:
            logger.warning("Circuit breaker is open")
            self._use_cached_fallback()
            return False
        except Exception as e:
            classified = classify_error(e)
            logger.error(f"Error fetching flags: {classified.message}")
            self._emit("error", classified)
            self._use_cached_fallback()
            return False

        seq = result.seq
        if result.not_modified:
            if seq <= self._applied_seq:
                return True  # a newer answer was applied meanwhile
            if self._last_etag == result.sent_etag:
                self._applied_seq = seq  # confirms the state the client holds
                return True
            # An older answer landed while this one was in flight: the 304 confirms
            # a state the client no longer holds, so ask again with the ETag it holds.
            return await self._fetch_flags(use_circuit)

        if seq <= self._applied_seq:
            return True  # older than what is applied: drop it
        self._applied_seq = seq
        self._last_etag = result.etag
        if result.reasons is not None:
            self._flag_reasons = result.reasons
        flags = result.flags or {}
        self._cache.set("flags", flags)
        self._update_flags(flags)
        return True

    async def _do_fetch_flags(self, url: str) -> _FetchResult:
        """Execute the actual fetch with retry."""
        result = await fetch_with_retry(
            lambda: self._single_fetch(url),
            self._config.retry,
        )

        if not result.success or result.data is None:
            raise result.error or Exception("Fetch failed")

        return result.data

    def _user_header(self) -> Optional[str]:
        """X-User-Context for the current user; warns once per user when it cannot be sent."""
        try:
            return _encode_user_context(self._user_context)
        except Exception as e:  # the attributes are the caller's objects
            if self._warned_user is not self._user_context:
                self._warned_user = self._user_context
                logger.warning(f"User attributes not sent, only the user ID is: {e}")
            return None

    async def _single_fetch(self, url: str) -> _FetchResult:
        """Single fetch attempt. Reads client state but does not change it."""
        headers = {
            "Authorization": f"Bearer {self._config.api_key}",
            "Content-Type": "application/json",
        }
        # User, ETag and number are read when sent: a retry that goes out later counts as
        # newer, so it must also ask for the user and the state the client holds by then.
        params = {"withReasons": "true"}
        if self._user_context:
            params["user_id"] = self._user_context.id
        user_header = self._user_header()
        if user_header:
            headers["X-User-Context"] = user_header
        sent_etag = self._last_etag
        self._fetch_seq += 1
        seq = self._fetch_seq
        if sent_etag:
            headers["If-None-Match"] = sent_etag

        response = await self._http_client.get(
            url, params=params, headers=headers,
            timeout=self._config.timeout_ms / 1000,
        )

        # Handle 304 Not Modified
        if response.status_code == 304:
            return _FetchResult(seq=seq, not_modified=True, sent_etag=sent_etag)

        # Handle errors
        if response.status_code == 401 or response.status_code == 403:
            raise AuthenticationError(
                f"Authentication failed: {response.status_code}",
                response.status_code,
            )

        if response.status_code == 429:
            retry_after = response.headers.get("Retry-After")
            raise RateLimitError(
                "Rate limit exceeded",
                retry_after=int(retry_after) if retry_after else None,
            )

        if response.status_code >= 500:
            raise RollgateError(
                f"Server error: {response.status_code}",
                status_code=response.status_code,
                retryable=True,
            )

        if not response.is_success:
            raise RollgateError(
                f"Request failed: {response.status_code}",
                status_code=response.status_code,
            )

        data = response.json()
        reasons: Optional[Dict[str, EvaluationReason]] = None
        if "reasons" in data:
            reasons = {
                k: EvaluationReason(
                    kind=EvaluationReasonKind(v.get("kind", "UNKNOWN")),
                    rule_id=v.get("ruleId"),
                    rule_index=v.get("ruleIndex"),
                    in_rollout=v.get("inRollout"),
                    error_kind=EvaluationErrorKind(v["errorKind"]) if v.get("errorKind") else None,
                )
                for k, v in data["reasons"].items()
            }
        return _FetchResult(
            seq=seq,
            not_modified=False,
            sent_etag=sent_etag,
            etag=response.headers.get("ETag"),
            flags=data.get("flags", {}),
            reasons=reasons,
        )

    def _update_flags(self, new_flags: Dict[str, bool]) -> None:
        """Update flags and emit change events."""
        old_flags = self._flags.copy()
        self._flags = new_flags.copy()

        # Emit change events for changed flags
        for key, value in self._flags.items():
            old_value = old_flags.get(key)
            if old_value != value:
                self._emit("flag_changed", key, value, old_value)

        self._emit("flags_updated", self.get_all_flags())

    def _use_cached_fallback(self) -> None:
        """Use cached flags as fallback."""
        cached = self._cache.get()
        if cached:
            self._update_flags(cached.flags)
            if cached.stale:
                self._emit("flags_stale", self.get_all_flags())

    def is_enabled(self, flag_key: str, default_value: bool = False) -> bool:
        """
        Check if a flag is enabled.

        Args:
            flag_key: The flag key to check
            default_value: Default value if flag not found

        Returns:
            True if the flag is enabled
        """
        return self.is_enabled_detail(flag_key, default_value).value

    def is_enabled_detail(
        self, flag_key: str, default_value: bool = False
    ) -> EvaluationDetail[bool]:
        """
        Check if a flag is enabled with evaluation reason.

        Args:
            flag_key: The flag key to check
            default_value: Default value if flag not found

        Returns:
            EvaluationDetail containing the value and reason
        """
        if not self._initialized:
            logger.warning("Client not initialized. Call init() first.")
            return EvaluationDetail(
                value=default_value,
                reason=error_reason(EvaluationErrorKind.CLIENT_NOT_READY),
            )

        if flag_key not in self._flags:
            return EvaluationDetail(
                value=default_value,
                reason=unknown_reason(),
            )

        value = self._flags[flag_key]
        self._telemetry_collector.record_evaluation(flag_key, value)
        # Use stored reason from server, or FALLTHROUGH as default
        stored_reason = self._flag_reasons.get(flag_key)
        return EvaluationDetail(
            value=value,
            reason=stored_reason if stored_reason else fallthrough_reason(in_rollout=value),
        )

    def bool_variation_detail(
        self, flag_key: str, default_value: bool = False
    ) -> EvaluationDetail[bool]:
        """
        Alias for is_enabled_detail for LaunchDarkly compatibility.

        Args:
            flag_key: The flag key to check
            default_value: Default value if flag not found

        Returns:
            EvaluationDetail containing the value and reason
        """
        return self.is_enabled_detail(flag_key, default_value)

    def get_all_flags(self) -> Dict[str, bool]:
        """
        Get all flags as a dictionary.

        Returns:
            Dictionary of flag keys to boolean values
        """
        return self._flags.copy()

    async def identify(self, user: UserContext) -> None:
        """
        Update user context and re-fetch flags.

        Args:
            user: New user context
        """
        self._user_context = user
        await self._fetch_flags()

    async def reset(self) -> None:
        """Clear user context and re-fetch flags."""
        self._user_context = None
        await self._fetch_flags()

    async def refresh(self) -> None:
        """Force refresh flags."""
        await self._fetch_flags()

    def track(self, options: TrackEventOptions) -> None:
        """Track a conversion event for A/B testing."""
        self._event_collector.track(options)

    async def flush_events(self) -> None:
        """Flush all buffered conversion events."""
        await self._event_collector.flush()

    async def flush_telemetry(self) -> None:
        """Flush all buffered telemetry data."""
        await self._telemetry_collector.flush()

    def get_telemetry_stats(self) -> dict:
        """Get current telemetry buffer statistics."""
        return self._telemetry_collector.get_buffer_stats()

    @property
    def circuit_state(self) -> CircuitState:
        """Get current circuit breaker state."""
        return self._circuit_breaker.state

    def get_circuit_stats(self):
        """Get circuit breaker statistics."""
        return self._circuit_breaker.get_stats()

    def reset_circuit(self) -> None:
        """Force reset the circuit breaker."""
        self._circuit_breaker.force_reset()

    def get_cache_stats(self):
        """Get cache statistics."""
        return self._cache.get_stats()

    def get_cache_hit_rate(self) -> float:
        """Get cache hit rate."""
        return self._cache.get_hit_rate()

    def clear_cache(self) -> None:
        """Clear the cache."""
        self._cache.clear()

    async def close(self) -> None:
        """Close the client and cleanup resources."""
        self._closing = True

        # Stop event collector and telemetry
        await self._event_collector.stop()
        await self._telemetry_collector.stop()

        # Cancel background tasks
        if self._poll_task:
            self._poll_task.cancel()
            try:
                await self._poll_task
            except asyncio.CancelledError:
                pass

        for task in (self._sse_task, self._refresh_task):
            if task:
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass
        self._stream_connected = False

        # Close HTTP client only if we own it
        if self._owns_http_client and self._http_client:
            await self._http_client.aclose()

        # Close cache (also clears its callbacks)
        self._cache.close()

        # Clear all callbacks to prevent memory leaks
        self._circuit_breaker.clear_callbacks()
        for event in self._callbacks:
            self._callbacks[event].clear()

    async def __aenter__(self) -> "RollgateClient":
        """Async context manager entry."""
        await self.init()
        return self

    async def __aexit__(self, exc_type, exc_val, exc_tb) -> None:
        """Async context manager exit."""
        await self.close()
