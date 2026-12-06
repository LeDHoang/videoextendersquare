"""Every credit pack must still cover the provider cost after Stripe's fee."""

from __future__ import annotations

from decimal import Decimal

import pytest

from core.pricing import CREDIT_USD, PRICE_MULTIPLIER
from server.billing.pack_economics import STRIPE_FEE_PROFILES, pack_economics
from server.billing.stripe_service import CREDIT_PACKS


@pytest.mark.parametrize("pack_id", sorted(CREDIT_PACKS))
@pytest.mark.parametrize("profile", sorted(STRIPE_FEE_PROFILES))
def test_every_pack_keeps_a_margin_after_stripe_fees(pack_id, profile):
    result = pack_economics(pack_id, profile)
    assert result["net_cents"] < result["amount_cents"]
    assert result["margin_per_credit_usd"] > 0
    assert Decimal("0") < result["margin_pct"] < Decimal("100")


def test_starter_pack_on_a_us_card():
    result = pack_economics("starter", "us_card")
    # 2.9% of $5.00 is 14.5 cents, rounded half up to 15, plus 30 cents.
    assert result["stripe_fee_cents"] == 45
    assert result["net_cents"] == 455
    assert result["net_per_credit_usd"] == Decimal("0.0091")
    # credits_for_cost rounds up, so a credit never buys more than $0.01 / 1.35 of provider cost.
    assert result["max_provider_cost_per_credit_usd"] == CREDIT_USD / PRICE_MULTIPLIER
    assert result["margin_per_credit_usd"] == Decimal("0.0091") - CREDIT_USD / PRICE_MULTIPLIER


def test_international_card_costs_more_than_a_us_card():
    us = pack_economics("creator", "us_card")
    abroad = pack_economics("creator", "international_converted")
    assert abroad["stripe_fee_cents"] > us["stripe_fee_cents"]
    assert abroad["margin_per_credit_usd"] < us["margin_per_credit_usd"]


def test_unknown_pack_or_profile_is_refused():
    with pytest.raises(KeyError):
        pack_economics("nope", "us_card")
    with pytest.raises(KeyError):
        pack_economics("starter", "nope")
