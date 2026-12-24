"""How email and attributes reach the API: the X-User-Context header."""

import base64
import json
import logging
from datetime import date

import httpx
import pytest
import respx

from rollgate import RollgateClient, RollgateConfig, UserContext
from rollgate.client import _encode_user_context


@pytest.mark.parametrize(
    "user, expected",
    [
        (None, None),
        (UserContext(id="", email="a@b.c"), None),
        (UserContext(id="u"), None),
        (UserContext(id="u", attributes={}), None),
        (UserContext(id="u", email="a@b.c"), {"id": "u", "email": "a@b.c"}),
        (UserContext(id=42, email="a@b.c"), {"id": "42", "email": "a@b.c"}),
        (
            UserContext(id="u", attributes={"city": "Forlì", "n": 1.5, "b": True}),
            {"id": "u", "attributes": {"city": "Forlì", "n": 1.5, "b": True}},
        ),
        (UserContext(id="u", attributes={"x": "日" * 1500}), {"id": "u", "attributes": {"x": "日" * 1500}}),
    ],
)
def test_encode(user, expected):
    header = _encode_user_context(user)
    assert (json.loads(base64.b64decode(header)) if header else None) == expected


@pytest.fixture
def route():
    with respx.mock:
        yield respx.get("https://api.rollgate.io/api/v1/sdk/flags").mock(
            return_value=httpx.Response(200, json={"flags": {"a": True}})
        )


def client():
    return RollgateClient(RollgateConfig(api_key="k", base_url="https://api.rollgate.io", refresh_interval_ms=0))


async def test_header_follows_the_user(route):
    c = client()
    await c.init(UserContext(id="u", attributes={"plan": "pro"}))
    sent = route.calls.last.request.headers["X-User-Context"]
    assert json.loads(base64.b64decode(sent)) == {"id": "u", "attributes": {"plan": "pro"}}
    await c.identify(UserContext(id="v"))
    assert "X-User-Context" not in route.calls.last.request.headers
    await c.identify(UserContext(id="u", email="a@b.c"))
    assert "X-User-Context" in route.calls.last.request.headers
    await c.reset()
    assert "X-User-Context" not in route.calls.last.request.headers
    await c.close()


class Broken(dict):
    def items(self):
        raise RuntimeError("detached")


@pytest.mark.parametrize(
    "attributes",
    [{"x": "x" * 6000}, {"x": float("nan")}, {"x": date(2026, 1, 2)}, {("a", "b"): 1}, Broken(x=1)],
    ids=["too large", "nan", "date", "key", "raises"],
)
async def test_attributes_that_cannot_be_sent_leave_the_id(route, attributes, caplog):
    c = client()
    with caplog.at_level(logging.WARNING):
        await c.init(UserContext(id="u", attributes=attributes))
        await c.refresh()
    assert len(route.calls) == 2
    request = route.calls.last.request
    assert request.url.params["user_id"] == "u"
    assert "X-User-Context" not in request.headers
    assert c.is_enabled("a") is True
    assert caplog.text.count("attributes not sent") == 1  # once per user, not at every poll
    await c.close()
