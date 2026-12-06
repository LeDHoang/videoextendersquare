"""Create the Stripe Prices (and optionally the webhook) for the credit packs.

Reads STRIPE_SECRET_KEY from the environment. Without a key it only prints
the plan. Run from the repo root, test mode first:

    STRIPE_SECRET_KEY=sk_test_... .venv/bin/python scripts/stripe_setup.py
    STRIPE_SECRET_KEY=sk_test_... .venv/bin/python scripts/stripe_setup.py \\
        --webhook-url https://<host>/api/billing/webhooks/stripe

Idempotent: each pack's Price is found by its lookup key, so a rerun creates
nothing and prints the same IDs. The lookup key carries the amount, so a
changed pack price gets a new Price and the old one is left alone. A live key
(sk_live_/rk_live_) is refused unless --live is given. Prints the env lines
to paste: SX_STRIPE_PRICE_* and, when it creates the webhook, its signing
secret (Stripe shows that secret only once). Exit 1 on a mismatch, 2 on bad input.
See docs/stripe-setup.md.
"""
from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path
from typing import Any, Callable, Mapping

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # repo root

from server.billing.stripe_service import CREDIT_PACKS, WEBHOOK_EVENTS  # noqa: E402

WEBHOOK_PATH = "/api/billing/webhooks/stripe"
WEBHOOK_DESCRIPTION = "ECHO credit packs"


def lookup_key(pack_id: str, pack: Mapping[str, Any]) -> str:
    return f"echo_credits_{pack_id}_usd{int(pack['amount_cents'])}"


def _get(obj: Any, key: str, default=None):
    if isinstance(obj, dict):
        return obj.get(key, default)
    return getattr(obj, key, default)


def _ensure_price(stripe, pack_id: str, pack: Mapping[str, Any], out: Callable[[str], None]) -> str | None:
    key = lookup_key(pack_id, pack)
    rows = _get(stripe.Price.list(lookup_keys=[key], active=True, limit=1), "data", []) or []
    if rows:
        price = rows[0]
        problems = []
        if _get(price, "unit_amount") != int(pack["amount_cents"]):
            problems.append(f"unit_amount {_get(price, 'unit_amount')} != {pack['amount_cents']}")
        if str(_get(price, "currency", "")).casefold() != "usd":
            problems.append(f"currency {_get(price, 'currency')} != usd")
        if _get(price, "type") != "one_time":
            problems.append(f"type {_get(price, 'type')} != one_time")
        if problems:
            out(f"ERROR: Price {_get(price, 'id')} ({key}) does not match pack {pack_id}: {'; '.join(problems)}")
            return None
        out(f"exists  {pack_id}: {_get(price, 'id')} ({key})")
        return str(_get(price, "id"))
    metadata = {"echo_pack_id": pack_id, "echo_credits": str(pack["credits"])}
    price = stripe.Price.create(
        currency="usd",
        unit_amount=int(pack["amount_cents"]),
        lookup_key=key,
        metadata=metadata,
        product_data={"name": f"ECHO {pack['label']}", "metadata": metadata},
    )
    out(f"created {pack_id}: {_get(price, 'id')} ({key})")
    return str(_get(price, "id"))


def _ensure_webhook(stripe, url: str, out: Callable[[str], None]) -> tuple[bool, str | None]:
    endpoints = _get(stripe.WebhookEndpoint.list(limit=100), "data", []) or []
    existing = next((e for e in endpoints if _get(e, "url") == url), None)
    if existing:
        enabled = set(_get(existing, "enabled_events", []) or [])
        missing = [e for e in WEBHOOK_EVENTS if e not in enabled and "*" not in enabled]
        if missing:
            out(f"ERROR: webhook {_get(existing, 'id')} for {url} lacks events: {', '.join(missing)}")
            out("Add them in the Stripe Dashboard (Developers > Webhooks) and rerun.")
            return False, None
        out(f"exists  webhook: {_get(existing, 'id')} ({url}); its signing secret is in the Dashboard")
        return True, None
    endpoint = stripe.WebhookEndpoint.create(
        url=url, enabled_events=list(WEBHOOK_EVENTS), description=WEBHOOK_DESCRIPTION
    )
    out(f"created webhook: {_get(endpoint, 'id')} ({url})")
    return True, str(_get(endpoint, "secret"))


def run(argv: list[str], env: Mapping[str, str], *, stripe_module=None, out: Callable[[str], None] = print) -> int:
    parser = argparse.ArgumentParser(description="Provision Stripe Prices for the ECHO credit packs.")
    parser.add_argument("--webhook-url", help=f"HTTPS URL ending in {WEBHOOK_PATH}; creates the endpoint if missing")
    parser.add_argument("--live", action="store_true", help="allow a live-mode key")
    args = parser.parse_args(argv)

    if args.webhook_url and not (args.webhook_url.startswith("https://") and args.webhook_url.endswith(WEBHOOK_PATH)):
        out(f"ERROR: --webhook-url must be https:// and end in {WEBHOOK_PATH}")
        return 2

    key = str(env.get("STRIPE_SECRET_KEY", "")).strip()
    if not key:
        out("Dry run: STRIPE_SECRET_KEY is not set, so nothing is sent to Stripe.")
        for pack_id, pack in CREDIT_PACKS.items():
            out(f"would ensure {pack_id}: one-time USD {pack['amount_cents']} cents, lookup key {lookup_key(pack_id, pack)}")
            out(f"  {pack['price_env']}=<price id>")
        if args.webhook_url:
            out(f"would ensure webhook {args.webhook_url} for: {', '.join(WEBHOOK_EVENTS)}")
        return 0
    if key.startswith(("sk_live_", "rk_live_")) and not args.live:
        out("ERROR: this is a live-mode key. Run in test mode first; pass --live to provision live mode.")
        return 2

    if stripe_module is None:
        import stripe as stripe_module  # noqa: PLC0415 - only needed with a key
    stripe_module.api_key = key
    out(f"Stripe {'LIVE' if key.startswith(('sk_live_', 'rk_live_')) else 'test'} mode")

    ok = True
    env_lines = []
    for pack_id, pack in CREDIT_PACKS.items():
        price_id = _ensure_price(stripe_module, pack_id, pack, out)
        if price_id is None:
            ok = False
        else:
            env_lines.append(f"{pack['price_env']}={price_id}")
    if args.webhook_url:
        webhook_ok, secret = _ensure_webhook(stripe_module, args.webhook_url, out)
        ok = ok and webhook_ok
        if secret:
            env_lines.append(f"STRIPE_WEBHOOK_SECRET={secret}")
    out("")
    out("# Paste into the server env:")
    for line in env_lines:
        out(line)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(run(sys.argv[1:], os.environ))
