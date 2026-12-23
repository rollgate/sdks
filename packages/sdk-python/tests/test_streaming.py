"""Streaming tests.

They run against an in-process fake that speaks the real wire format of
/api/v1/sdk/stream (": ping", "init" with the raw value, "flag-changed" with only
the key, then "rules-full") and a content-hash ETag on /api/v1/sdk/flags.
They do not run against the real API: the end-to-end check is the sdk-live
matrix in the rollgate repo.
"""

import asyncio
import json
import time
from typing import Dict, List, Optional

import pytest

import rollgate.client as client_module
from rollgate import RollgateClient, RollgateConfig, UserContext
from rollgate.circuit_breaker import CircuitBreakerConfig, CircuitState
from rollgate.client import _FetchResult
from rollgate.retry import RetryConfig


class FakeAPI:
    """Minimal HTTP/1.1 server with the two SDK endpoints."""

    def __init__(self) -> None:
        self.enabled = True
        self.refuse_stream = False
        self.flag_requests = 0
        self.stream_connections = 0
        self.fail_flags = 0  # next N flag requests answer 500
        self.always_304 = False  # like a broken cache in front of the API
        self.stream_refusals = 0
        self.delays: List[float] = []  # per flag request, consumed in order
        self.user_values: Dict[str, bool] = {}  # evaluated value per user_id
        self._streams: List[asyncio.StreamWriter] = []
        self._writers: List[asyncio.StreamWriter] = []
        self._server: Optional[asyncio.base_events.Server] = None
        self.url = ""

    async def start(self) -> "FakeAPI":
        self._server = await asyncio.start_server(self._handle, "127.0.0.1", 0)
        port = self._server.sockets[0].getsockname()[1]
        self.url = f"http://127.0.0.1:{port}"
        return self

    async def stop(self) -> None:
        for w in list(self._writers):
            w.close()
        if self._server:
            self._server.close()

    def _rules_full(self) -> bytes:
        rule = {"id": "x", "key": "f", "enabled": self.enabled, "rollout": 100}
        data = json.dumps({"version": "1", "flags": {"f": rule}})
        return f"event: rules-full\ndata: {data}\n\n".encode()

    async def push(self, raw: bytes) -> None:
        for w in list(self._streams):
            try:
                w.write(raw)
                await w.drain()
            except (ConnectionError, RuntimeError):
                pass

    async def set_enabled(self, value: bool) -> None:
        self.enabled = value
        await self.push(b'event: flag-changed\ndata: {"key":"f"}\n\n' + self._rules_full())

    async def _handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self._writers.append(writer)
        try:
            while True:
                try:
                    head = await reader.readuntil(b"\r\n\r\n")
                except (asyncio.IncompleteReadError, ConnectionError):
                    return
                lines = head.decode().split("\r\n")
                target = lines[0].split(" ")[1]
                headers = {}
                for line in lines[1:]:
                    if ":" in line:
                        k, v = line.split(":", 1)
                        headers[k.strip().lower()] = v.strip()
                path, _, query = target.partition("?")
                if path == "/api/v1/sdk/stream":
                    await self._stream(reader, writer)
                    return
                await self._flags(writer, query, headers)
        finally:
            if writer in self._writers:
                self._writers.remove(writer)

    async def _flags(self, writer: asyncio.StreamWriter, query: str, headers: Dict[str, str]) -> None:
        self.flag_requests += 1
        value = self.enabled
        for part in query.split("&"):
            if part.startswith("user_id=") and part[8:] in self.user_values:
                value = self.user_values[part[8:]]
        delay = self.delays.pop(0) if self.delays else 0.0
        if self.fail_flags > 0:
            self.fail_flags -= 1
            writer.write(b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\n\r\n")
            await writer.drain()
            return
        await asyncio.sleep(delay)
        etag = '"t"' if value else '"f"'
        if self.always_304 or headers.get("if-none-match") == etag:
            writer.write(b"HTTP/1.1 304 Not Modified\r\nETag: " + etag.encode() + b"\r\n\r\n")
        else:
            body = json.dumps({"flags": {"f": value}}).encode()
            writer.write(
                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nETag: "
                + etag.encode()
                + b"\r\nContent-Length: "
                + str(len(body)).encode()
                + b"\r\n\r\n"
                + body
            )
        await writer.drain()

    async def _stream(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        if self.refuse_stream:
            self.stream_refusals += 1
            body = b'{"detail":"SSE connection limit exceeded"}'
            writer.write(
                b"HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/problem+json\r\n"
                b"Content-Length: " + str(len(body)).encode() + b"\r\n\r\n" + body
            )
            await writer.drain()
            return
        self.stream_connections += 1
        writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n")
        # Like the API without user_id: init carries the raw value.
        init = json.dumps({"flags": {"f": self.enabled}})
        writer.write(b": ping\n\nevent: init\ndata: " + init.encode() + b"\n\n" + self._rules_full())
        await writer.drain()
        self._streams.append(writer)
        try:
            # The client sends nothing more: EOF or a reset means it went away.
            while not writer.is_closing():
                try:
                    if not await reader.read(1024):
                        break
                except ConnectionError:
                    break
        finally:
            self._streams.remove(writer)


@pytest.fixture
async def api():
    fake = await FakeAPI().start()
    yield fake
    await fake.stop()


def streaming_config(url: str, refresh_ms: int = 0, timeout_ms: int = 2000) -> RollgateConfig:
    return RollgateConfig(
        api_key="test-key",
        base_url=url,
        enable_streaming=True,
        refresh_interval_ms=refresh_ms,
        timeout_ms=timeout_ms,
        retry=RetryConfig(max_retries=0),
    )


async def wait_for(client: RollgateClient, want: object, within: float = 3.0) -> None:
    deadline = time.monotonic() + within
    last: object = None
    while time.monotonic() < deadline:
        last = client.is_enabled("f", not want)
        if last is want:
            return
        await asyncio.sleep(0.02)
    raise AssertionError(f"flag f did not become {want!r} within {within}s (last {last!r})")


async def wait_streams(api: FakeAPI, n: int, within: float = 3.0) -> None:
    deadline = time.monotonic() + within
    while time.monotonic() < deadline:
        if api.stream_connections >= n:
            return
        await asyncio.sleep(0.01)
    raise AssertionError(f"stream connections: got {api.stream_connections}, want {n}")


async def test_streaming_follows_flag_changes(api):
    client = RollgateClient(streaming_config(api.url))
    await client.init()
    try:
        await wait_streams(api, 1)
        await asyncio.sleep(0.2)
        await api.set_enabled(False)
        await wait_for(client, False)
        await api.set_enabled(True)
        await wait_for(client, True)
    finally:
        await client.close()


async def test_rules_full_never_replaces_a_flag_value(api):
    client = RollgateClient(streaming_config(api.url))
    await client.init()
    try:
        await wait_streams(api, 1)
        for _ in range(3):
            await api.push(api._rules_full())
        await asyncio.sleep(0.3)
        assert client.is_enabled("f", False) is True
        assert all(isinstance(v, bool) for v in client.get_all_flags().values())
    finally:
        await client.close()


async def test_init_does_not_override_rest(api):
    """The stream's init carries the raw value; REST evaluates it for the user."""
    api.user_values["u1"] = False
    client = RollgateClient(streaming_config(api.url))
    await client.init(UserContext(id="u1"))
    try:
        await wait_streams(api, 1)
        await asyncio.sleep(0.3)
        assert client.is_enabled("f", True) is False
    finally:
        await client.close()


async def test_stream_outlives_request_timeout(api):
    """The server is quiet for 30 s between keepalives: the request timeout must not cut the stream."""
    client = RollgateClient(streaming_config(api.url, timeout_ms=300))
    await client.init()
    try:
        await wait_streams(api, 1)
        await asyncio.sleep(1.5)
        assert api.stream_connections == 1
        await api.set_enabled(False)
        await wait_for(client, False)
    finally:
        await client.close()


async def test_silent_stream_is_dropped(api, monkeypatch):
    monkeypatch.setattr(client_module, "SSE_IDLE_TIMEOUT_S", 0.5)
    client = RollgateClient(streaming_config(api.url))
    await client.init()
    try:
        await wait_streams(api, 2, within=4.0)
    finally:
        await client.close()


async def test_refused_stream_falls_back_to_polling(api):
    api.refuse_stream = True
    client = RollgateClient(streaming_config(api.url, refresh_ms=100))
    await client.init()
    try:
        await asyncio.sleep(0.2)
        api.enabled = False
        await wait_for(client, False)
    finally:
        await client.close()


async def test_polling_pauses_while_stream_is_connected(api):
    client = RollgateClient(streaming_config(api.url, refresh_ms=100))
    await client.init()
    try:
        await wait_streams(api, 1)
        await asyncio.sleep(0.3)
        before = api.flag_requests
        await asyncio.sleep(1.0)
        assert api.flag_requests - before <= 1
    finally:
        await client.close()


async def test_failed_refresh_is_retried(api):
    client = RollgateClient(streaming_config(api.url))
    await client.init()
    try:
        await wait_streams(api, 1)
        await asyncio.sleep(0.3)
        api.fail_flags = 1
        await api.set_enabled(False)
        await wait_for(client, False, within=4.0)
    finally:
        await client.close()


async def test_close_ends_the_stream(api):
    client = RollgateClient(streaming_config(api.url))
    await client.init()
    await wait_streams(api, 1)
    await client.close()
    deadline = time.monotonic() + 2.0
    while api._streams and time.monotonic() < deadline:
        await asyncio.sleep(0.02)
    assert not api._streams


def polling_config(url: str) -> RollgateConfig:
    return RollgateConfig(
        api_key="k", base_url=url, refresh_interval_ms=0, timeout_ms=3000,
        retry=RetryConfig(max_retries=0),
    )


async def test_stale_fetch_does_not_win(api):
    client = RollgateClient(polling_config(api.url))
    await client.init()
    try:
        api.enabled = False
        api.delays = [0.4]
        slow = asyncio.create_task(client.refresh())  # reads off, answers late
        await asyncio.sleep(0.1)
        api.enabled = True
        await client.refresh()  # newer: 304 for on
        await slow
        assert client.is_enabled("f", False) is True
    finally:
        await client.close()


async def test_not_modified_after_older_answer_refetches(api):
    """A 304 confirms the state its ETag names; if an older answer landed meanwhile, refetch."""
    client = RollgateClient(polling_config(api.url))
    await client.init()
    try:
        api.enabled = False
        api.delays = [0.4, 0.8]
        a = asyncio.create_task(client.refresh())  # reads off, 200 at 0.4 s
        await asyncio.sleep(0.1)
        api.enabled = True
        await client.refresh()  # sent with the on ETag, 304 at 0.9 s, after off was applied
        await a
        assert client.is_enabled("f", False) is True
    finally:
        await client.close()


async def test_newer_full_answer_wins_over_older_one(api):
    client = RollgateClient(polling_config(api.url))
    await client.init()
    try:
        client._last_etag = None
        api.enabled = False
        api.delays = [0.4]
        slow = asyncio.create_task(client.refresh())
        await asyncio.sleep(0.1)
        api.enabled = True
        client._last_etag = None
        await client.refresh()
        await slow
        assert client.is_enabled("f", False) is True
    finally:
        await client.close()


async def test_older_not_modified_is_ignored(api):
    """A 304 older than the applied answer confirms nothing and must not trigger a refetch."""
    client = RollgateClient(polling_config(api.url))
    await client.init()
    try:
        api.delays = [0.4]
        a = asyncio.create_task(client.refresh())  # sent with the on ETag, 304 at 0.4 s
        await asyncio.sleep(0.1)
        api.enabled = False
        await client.refresh()  # newer: 200 off, applied first
        before = api.flag_requests
        await a
        assert api.flag_requests == before
        assert client.is_enabled("f", True) is False
    finally:
        await client.close()


async def test_refetch_after_stale_not_modified_is_bounded(api):
    """Even if every answer is 304, the refetch after an unconfirmable 304 must stop."""
    client = RollgateClient(polling_config(api.url))
    await client.init()
    try:
        api.always_304 = True
        api.delays = [0.3]
        a = asyncio.create_task(client.refresh())  # sent with the on ETag
        await asyncio.sleep(0.1)
        client._last_etag = '"x"'  # as if an older answer landed meanwhile
        before = api.flag_requests
        await a
        assert api.flag_requests - before <= 2
    finally:
        await client.close()


async def test_retried_fetch_is_ordered_by_when_it_was_sent(api):
    """A retry goes out later than a fetch started after it: its answer is the newer one."""
    client = RollgateClient(RollgateConfig(
        api_key="k", base_url=api.url, refresh_interval_ms=0, timeout_ms=3000,
        retry=RetryConfig(max_retries=1, base_delay_ms=400, jitter_factor=0.0),
    ))
    await client.init()
    try:
        api.fail_flags = 1
        a = asyncio.create_task(client.refresh())  # 500 now, retried at 0.4 s
        await asyncio.sleep(0.1)
        await client.refresh()  # served now: 304 for on
        api.enabled = False
        await a  # the retry reads off
        assert client.is_enabled("f", True) is False
    finally:
        await client.close()


async def test_close_stops_the_refresher(api):
    client = RollgateClient(streaming_config(api.url))
    await client.init()
    await wait_streams(api, 1)
    refresher = client._refresh_task
    await client.close()
    assert refresher is not None and refresher.done()


async def test_refused_stream_backs_off(api):
    """Over the plan's SSE limit the server answers 429: retries must slow down (1 s, 2 s, ...)."""
    api.refuse_stream = True
    client = RollgateClient(streaming_config(api.url))
    await client.init()
    try:
        await asyncio.sleep(2.5)  # attempts at 0 s and 1 s; the next one is due at 3 s
        assert api.stream_refusals <= 2
    finally:
        await client.close()


async def test_polling_resumes_after_stream_error(api, monkeypatch):
    monkeypatch.setattr(client_module, "SSE_IDLE_TIMEOUT_S", 0.5)
    client = RollgateClient(streaming_config(api.url, refresh_ms=100))
    await client.init()
    try:
        await wait_streams(api, 1)
        api.refuse_stream = True  # the silent stream times out, reconnects are refused
        await asyncio.sleep(1.0)
        api.enabled = False
        await wait_for(client, False)
    finally:
        await client.close()


async def test_dropped_answer_leaves_no_etag(api):
    """An answer dropped as older must not leave its ETag: a later 304 would confirm its values."""
    client = RollgateClient(polling_config(api.url))
    await client.init()
    try:
        api.enabled = False
        api.delays = [0.4]
        a = asyncio.create_task(client.refresh())  # reads off, answers late
        await asyncio.sleep(0.1)
        api.enabled = True
        await client.refresh()  # newer: 304 for on
        await a  # off arrives and is dropped
        api.enabled = False
        await client.refresh()
        assert client.is_enabled("f", True) is False
    finally:
        await client.close()


async def test_second_init_opens_no_second_stream(api):
    client = RollgateClient(streaming_config(api.url))
    await client.init()
    await client.init()
    try:
        await asyncio.sleep(0.5)
        assert api.stream_connections == 1
    finally:
        await client.close()


async def test_retry_after_identify_asks_for_the_new_user(api):
    """A retry that goes out after identify() is numbered as newer: it must ask for the new user."""
    api.user_values.update({"u1": True, "u2": False})
    client = RollgateClient(RollgateConfig(
        api_key="k", base_url=api.url, refresh_interval_ms=0, timeout_ms=3000,
        retry=RetryConfig(max_retries=1, base_delay_ms=400, jitter_factor=0.0),
    ))
    await client.init(UserContext(id="u1"))
    try:
        api.fail_flags = 1
        a = asyncio.create_task(client.refresh())  # for u1: 500 now, retried at 0.4 s
        await asyncio.sleep(0.1)
        await client.identify(UserContext(id="u2"))
        await a
        assert client.is_enabled("f", True) is False
    finally:
        await client.close()


async def test_second_init_starts_no_second_poller(api):
    client = RollgateClient(RollgateConfig(
        api_key="k", base_url=api.url, refresh_interval_ms=200, timeout_ms=3000,
        retry=RetryConfig(max_retries=0),
    ))
    await client.init()
    await client.init()
    try:
        before = api.flag_requests
        await asyncio.sleep(1.1)
        assert api.flag_requests - before <= 6  # one poller: ~5 in 1.1 s; two would make ~10
    finally:
        await client.close()


async def test_init_restarts_a_stopped_stream(api):
    client = RollgateClient(streaming_config(api.url))
    await client.init()
    try:
        await wait_streams(api, 1)
        for task in (client._sse_task, client._refresh_task):
            task.cancel()
        await asyncio.sleep(0.1)
        await client.init()
        await wait_streams(api, 2)
        await api.set_enabled(False)
        await wait_for(client, False)
    finally:
        await client.close()


def breaker_config(url: str) -> RollgateConfig:
    """A circuit that opens after 2 failures and stays open for longer than any test."""
    config = streaming_config(url)
    config.circuit_breaker = CircuitBreakerConfig(failure_threshold=2, recovery_timeout_ms=3_600_000)
    return config


async def test_failed_stream_refetches_do_not_open_the_circuit(api):
    client = RollgateClient(breaker_config(api.url))
    await client.init()
    try:
        await wait_streams(api, 1)
        await asyncio.sleep(0.3)
        api.fail_flags = 100
        await api.set_enabled(False)
        deadline = time.monotonic() + 4.0
        while api.fail_flags > 98 and time.monotonic() < deadline:
            await asyncio.sleep(0.01)
        assert api.fail_flags == 98
        # Checked while the server still fails: a success would close the circuit
        await asyncio.sleep(0.1)
        assert client.circuit_state == CircuitState.CLOSED
        api.fail_flags = 0
        await wait_for(client, False, within=4.0)
    finally:
        await client.close()


async def test_change_is_seen_with_the_circuit_open(api):
    client = RollgateClient(breaker_config(api.url))
    await client.init()
    try:
        await wait_streams(api, 1)
        await asyncio.sleep(0.3)
        client._circuit_breaker.force_open()
        await api.set_enabled(False)
        await wait_for(client, False)
        # The answer proves the server is back: identify must not be refused
        await asyncio.sleep(0.1)
        assert client.circuit_state == CircuitState.CLOSED
        before = api.flag_requests
        await client.identify(UserContext(id="u"))
        assert api.flag_requests == before + 1
    finally:
        await client.close()


async def test_stream_success_keeps_other_failures_counted(api):
    client = RollgateClient(breaker_config(api.url))
    await client.init()
    try:
        await wait_streams(api, 1)
        await asyncio.sleep(0.3)
        api.fail_flags = 1
        await client.refresh()
        await api.set_enabled(False)
        await wait_for(client, False)
        await asyncio.sleep(0.1)
        api.fail_flags = 1
        await client.refresh()
        assert client.circuit_state == CircuitState.OPEN
    finally:
        await client.close()


async def test_not_modified_refetch_from_the_stream_ignores_the_open_circuit(api):
    """The second request after a 304 for a state no longer held is a stream refetch too."""
    client = RollgateClient(breaker_config(api.url))
    await client.init()
    try:
        await wait_streams(api, 1)
        await asyncio.sleep(0.3)
        client._circuit_breaker.force_open()
        real, answers = client._single_fetch, []

        async def stale_304_first(url):
            answers.append(url)
            if len(answers) == 1:
                client._fetch_seq += 1
                return _FetchResult(seq=client._fetch_seq, not_modified=True, sent_etag="gone")
            return await real(url)

        client._single_fetch = stale_304_first
        await api.set_enabled(False)
        # Below the 1 s backoff: a refused second request would only be retried after it
        await wait_for(client, False, within=0.8)
    finally:
        await client.close()


async def test_refresh_still_uses_the_circuit(api):
    client = RollgateClient(breaker_config(api.url))
    await client.init()
    try:
        await wait_streams(api, 1)
        await asyncio.sleep(0.3)
        api.fail_flags = 10
        await client.refresh()
        await client.refresh()
        assert client.circuit_state == CircuitState.OPEN
        before = api.flag_requests
        await client.refresh()
        assert api.flag_requests == before
    finally:
        await client.close()


async def test_stream_success_closes_a_half_open_circuit(api):
    """Half-open, a single failure would open the circuit again."""
    client = RollgateClient(breaker_config(api.url))
    await client.init()
    try:
        await wait_streams(api, 1)
        await asyncio.sleep(0.3)
        client._circuit_breaker._transition_to(CircuitState.HALF_OPEN)
        await api.set_enabled(False)
        await wait_for(client, False)
        await asyncio.sleep(0.1)
        assert client.circuit_state == CircuitState.CLOSED
    finally:
        await client.close()
