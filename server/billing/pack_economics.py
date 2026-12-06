"""What a credit pack nets after Stripe's fee, against the provider cost it buys.

Reporting only: nothing here charges, quotes or grants. The fee rates are
Stripe's public US standard pricing, checked 2026-10-26 (docs/to-beta.md, beta
cost table); re-check them at https://stripe.com/pricing before relying on a figure.
"""

from __future__ import annotations

from decimal import ROUND_HALF_UP, Decimal
from typing import Any

from core.pricing import CREDIT_USD, PRICE_MULTIPLIER

from .stripe_service import CREDIT_PACKS

STRIPE_FEES_VERIFIED_AT = "2026-10-26"

STRIPE_FEE_PROFILES = {
    # 2.9% + 30 cents per successful US card charge.
    "us_card": {"percent": Decimal("0.029"), "fixed_cents": 30},
    # Worst case: + 1.5% international card + 1% currency conversion.
    "international_converted": {"percent": Decimal("0.054"), "fixed_cents": 30},
}


def pack_economics(pack_id: str, fee_profile: str = "us_card") -> dict[str, Any]:
    """Net revenue and margin per credit for one pack under one fee profile.

    credits_for_cost rounds every charge up, so a credit never pays for more
    than CREDIT_USD / PRICE_MULTIPLIER of provider cost: that is the bound the
    margin is measured against. Free credits (starter, rewards) are not counted.
    """
    pack = CREDIT_PACKS[pack_id]
    fee = STRIPE_FEE_PROFILES[fee_profile]
    amount = int(pack["amount_cents"])
    credits = int(pack["credits"])
    fee_cents = int((amount * fee["percent"]).to_integral_value(rounding=ROUND_HALF_UP)) + int(fee["fixed_cents"])
    net_cents = amount - fee_cents
    net_per_credit = Decimal(net_cents) / 100 / credits
    max_cost_per_credit = CREDIT_USD / PRICE_MULTIPLIER
    margin = net_per_credit - max_cost_per_credit
    return {
        "pack_id": pack_id,
        "fee_profile": fee_profile,
        "amount_cents": amount,
        "credits": credits,
        "stripe_fee_cents": fee_cents,
        "net_cents": net_cents,
        "net_per_credit_usd": net_per_credit,
        "max_provider_cost_per_credit_usd": max_cost_per_credit,
        "margin_per_credit_usd": margin,
        "margin_pct": margin / net_per_credit * 100,
    }
