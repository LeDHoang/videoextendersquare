"""scripts/stripe_setup.py provisions the credit-pack Prices and the webhook.

Runs against a fake Stripe module only: no network, no keys.
"""

from __future__ import annotations

import importlib.util
import inspect
import re
from pathlib import Path

import pytest

from server.billing import stripe_service
from server.billing.stripe_service import CREDIT_PACKS, WEBHOOK_EVENTS

_SPEC = importlib.util.spec_from_file_location(
    "stripe_setup", Path(__file__).resolve().parents[1] / "scripts" / "stripe_setup.py"
)
stripe_setup = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(stripe_setup)

TEST_KEY = {"STRIPE_SECRET_KEY": "sk_test_fake"}


class FakeStripe:
    def __init__(self):
        self.api_key = None
        self.prices: list[dict] = []
        self.endpoints: list[dict] = []
        self.created_prices: list[dict] = []
        self.created_endpoints: list[dict] = []
        fake = self

        class Price:
            @staticmethod
            def list(lookup_keys=(), active=None, limit=10):
                rows = [p for p in fake.prices if p["lookup_key"] in lookup_keys and (active is None or p["active"] == active)]
                return {"data": rows}

            @staticmethod
            def create(**kwargs):
                row = {
                    "id": f"price_{len(fake.prices) + 1}",
                    "active": True,
                    "type": "one_time",
                    **{k: kwargs[k] for k in ("currency", "unit_amount", "lookup_key", "metadata")},
                }
                fake.prices.append(row)
                fake.created_prices.append(kwargs)
                return row

        class WebhookEndpoint:
            @staticmethod
            def list(limit=100):
                return {"data": list(fake.endpoints)}

            @staticmethod
            def create(**kwargs):
                row = {"id": f"we_{len(fake.endpoints) + 1}", "secret": "whsec_fake", **kwargs}
                fake.endpoints.append(row)
                fake.created_endpoints.append(kwargs)
                return row

        self.Price = Price
        self.WebhookEndpoint = WebhookEndpoint


def run(argv, env, fake=None):
    lines: list[str] = []
    code = stripe_setup.run(argv, env, stripe_module=fake, out=lines.append)
    return code, "\n".join(lines)


def test_webhook_events_match_what_process_webhook_handles():
    handled = set(re.findall(r'"((?:checkout\.session|charge)\.[a-z_.]+)"', inspect.getsource(stripe_service.process_webhook)))
    assert set(WEBHOOK_EVENTS) == handled


def test_dry_run_without_a_key_calls_nothing_and_prints_the_plan():
    code, text = run([], {})
    assert code == 0
    assert "dry run" in text.lower()
    for pack in CREDIT_PACKS.values():
        assert pack["price_env"] in text


def test_live_key_is_refused_without_the_live_flag():
    fake = FakeStripe()
    code, text = run([], {"STRIPE_SECRET_KEY": "sk_live_abc"}, fake)
    assert code == 2
    assert "--live" in text
    assert fake.created_prices == []
    assert fake.api_key is None


def test_creates_one_usd_price_per_pack_at_the_exact_amount():
    fake = FakeStripe()
    code, text = run([], TEST_KEY, fake)
    assert code == 0
    assert fake.api_key == "sk_test_fake"
    assert len(fake.created_prices) == len(CREDIT_PACKS)
    for created, (pack_id, pack) in zip(fake.created_prices, CREDIT_PACKS.items()):
        assert created["currency"] == "usd"
        assert created["unit_amount"] == pack["amount_cents"]
        assert created["lookup_key"] == stripe_setup.lookup_key(pack_id, pack)
        assert created["metadata"]["echo_pack_id"] == pack_id
        assert "recurring" not in created
    for pack, price in zip(CREDIT_PACKS.values(), fake.prices):
        assert f"{pack['price_env']}={price['id']}" in text


def test_second_run_reuses_the_prices():
    fake = FakeStripe()
    run([], TEST_KEY, fake)
    first_ids = [p["id"] for p in fake.prices]
    code, text = run([], TEST_KEY, fake)
    assert code == 0
    assert len(fake.created_prices) == len(CREDIT_PACKS)
    assert [p["id"] for p in fake.prices] == first_ids
    for pack, price_id in zip(CREDIT_PACKS.values(), first_ids):
        assert f"{pack['price_env']}={price_id}" in text


def test_a_price_whose_amount_drifted_is_an_error():
    fake = FakeStripe()
    run([], TEST_KEY, fake)
    fake.prices[0]["unit_amount"] = 499
    code, text = run([], TEST_KEY, fake)
    assert code == 1
    assert "does not match" in text
    assert len(fake.created_prices) == len(CREDIT_PACKS)


def test_webhook_endpoint_is_created_once_with_the_handled_events():
    fake = FakeStripe()
    url = "https://example.test/api/billing/webhooks/stripe"
    code, text = run(["--webhook-url", url], TEST_KEY, fake)
    assert code == 0
    assert fake.created_endpoints == [
        {"url": url, "enabled_events": list(WEBHOOK_EVENTS), "description": stripe_setup.WEBHOOK_DESCRIPTION}
    ]
    assert "STRIPE_WEBHOOK_SECRET=whsec_fake" in text

    code, text = run(["--webhook-url", url], TEST_KEY, fake)
    assert code == 0
    assert len(fake.created_endpoints) == 1
    assert "whsec_fake" not in text


def test_existing_webhook_missing_an_event_is_an_error():
    fake = FakeStripe()
    url = "https://example.test/api/billing/webhooks/stripe"
    fake.endpoints.append({"id": "we_old", "url": url, "enabled_events": ["checkout.session.completed"]})
    code, text = run(["--webhook-url", url], TEST_KEY, fake)
    assert code == 1
    assert "charge.refunded" in text
    assert fake.created_endpoints == []


def test_webhook_url_must_be_https_and_point_at_the_route():
    fake = FakeStripe()
    code, text = run(["--webhook-url", "http://example.test/api/billing/webhooks/stripe"], TEST_KEY, fake)
    assert code == 2
    code, text = run(["--webhook-url", "https://example.test/hook"], TEST_KEY, fake)
    assert code == 2
    assert fake.created_endpoints == []
