# Credit pricing review before Stripe goes live

Reviewed 2026-12-07 on `origin/dev` (`084e7528`). This review reports and recommends only. It changes no price, pack or multiplier: the deck (`marketing/deck`, F11) and its revenue model cite the current figures.

## The structure today

| Piece | Value | Where |
|---|---|---|
| One ECHO Credit | $0.01 of service value, whole integers | `core/pricing.py` `CREDIT_USD` |
| Charge per cloud stage | `ceil(provider_cost_usd × 1.35 × 100)` credits | `core/pricing.py` `credits_for_cost`, `PRICE_MULTIPLIER` |
| Packs (one-time, USD) | $5 = 500, $10 = 1,050 (+5%), $25 = 2,750 (+10%) | `server/billing/stripe_service.py` `CREDIT_PACKS` |
| Provider prices | fallback prices in `core/models.py`; live repricing from fal's pricing API every `SX_FAL_PRICE_SYNC_S` (default 3600 s) | `server/fal_prices.py` |
| Quotes | locked for 10 minutes, bound to the staged file's fingerprint | `core/pricing.py` `QUOTE_TTL_SECONDS` |
| Purchase | Stripe Checkout, `mode=payment`; credits granted only from the webhook, once per Checkout Session | `server/billing/stripe_service.py` |
| Refund or dispute | credits revoked pro rata; a wallet can go negative and then blocks new credit jobs | same |
| Free credits | `SX_STARTER_CREDITS` once on email verification (default 0); reel rewards | `server/billing/service.py` |
| Flags | `SX_CREDITS_ENABLED`, `SX_STRIPE_ENABLED`, `SX_REEL_REWARDS_ENABLED`, all off | `RUNNING.md` |

Typical job charges at today's prices: a 10 s Luma Ray 3.2 reframe is 81 credits at 540p ($0.60), 162 at 720p ($1.20) and 486 at 1080p ($3.60).

Extend+ (4K 180° outpaint on the rented GPU) is not on `dev`. On the `extend-plus` branch it is a flat $0.74 per clip of 1–15 s, which `credits_for_cost` turns into 100 credits. The $0.74 is one measured 15 s 4K clip on an H100 at RunPod Serverless flex rates (`docs/vr-outpaint-inference-runpod.md` on that branch). Unlike a fal price it is not billed per clip: cold starts, idle workers and failed runs are extra, and a shorter clip costs the same credits. So the margin below holds for Extend+ only while the real GPU spend per clip stays at or under $0.74.

## Margin per pack after Stripe's fee

`server/billing/pack_economics.py` `pack_economics(pack_id, fee_profile)` computes this; `tests/test_pack_economics.py` fails if any pack stops covering its provider cost under either fee profile.

Because every charge rounds up, a credit never pays for more than $0.01 / 1.35 = $0.007407 of provider cost. Margin is net revenue per credit minus that bound.

Fee profiles (Stripe's public US pricing, checked 2026-10-26): US card 2.9% + 30¢; worst case international card with currency conversion 5.4% + 30¢.

| Pack | Fee profile | Stripe fee | Net | Net per credit | Margin per credit | Margin |
|---|---|---|---|---|---|---|
| $5 / 500 | US card | 45¢ | $4.55 | $0.009100 | $0.001693 | 18.6% |
| $5 / 500 | International | 57¢ | $4.43 | $0.008860 | $0.001453 | 16.4% |
| $10 / 1,050 | US card | 59¢ | $9.41 | $0.008962 | $0.001554 | 17.3% |
| $10 / 1,050 | International | 84¢ | $9.16 | $0.008724 | $0.001316 | 15.1% |
| $25 / 2,750 | US card | $1.03 | $23.97 | $0.008716 | $0.001309 | 15.0% |
| $25 / 2,750 | International | $1.65 | $23.35 | $0.008491 | $0.001084 | 12.8% |

Every pack is positive in every case, which answers the open item in `docs/to-beta.md` ("Recompute per-clip margin ... against the $5/$10/$25 packs"): the margin is per credit, so it holds for every model and clip length, as long as the quoted provider cost is what fal actually bills. That comparison against the fal dashboard is still an open rollout gate (`docs/outpainting-credits-progress.md`). The pack bonus costs more than the fixed fee saves, so the $25 pack earns the least per credit.

Not counted above, and each one eats into the margin:

- **Free credits.** Starter credits and reel rewards are pure cost. Rewards pay 1 credit per 10 qualified reels, at most 5 milestones a day, and a milestone is a jackpot 2% of the time (+20) and 0.5% of the time (+50). The expected value is 1.65 credits a milestone, so a viewer who maxes out every day earns about 8 credits ($0.06 of provider cost) a day, about 250 a month. The worst single day is 250 credits. The network cap (`SX_REEL_REWARD_IP_DAILY_CREDITS`, 25) counts awarded claims, not credits, so it does not bound jackpot size.
- **Unspent credits.** Purchased credits never expire. They are a liability until spent, not revenue.
- **Refund and dispute fees.** Stripe keeps its processing fee on a refund, and a dispute adds Stripe's dispute fee on top. Credits are revoked, but the fee is lost.
- **Tax.** No Stripe Tax and no tax-inclusive prices are set up. Prices are tax-exclusive today, and `docs/to-beta.md` keeps tax and legal copy as a release gate.
- **fal price drift inside a quote.** A quote keeps its price for 10 minutes even if the fal sync raises the price meanwhile.

## Stripe checks done in this review

- **Adaptive Pricing (local-currency Checkout). Fixed in this branch by raising the pin to `stripe>=12,<13`.** From API version `2025-03-31.basil`, an Adaptive Pricing session keeps `currency` and `amount_total` in the integration currency and amount (USD, the pack price); the customer's local amount appears only in `presentment_details`. Before that version, `currency` was the customer's local currency and the USD amount sat in `currency_conversion`. stripe-python 11.6.1 sends `2025-02-24.acacia` and 12.5.2 sends `2025-08-27.basil` (checked in a scratch venv). Under the old `stripe>=11,<13` pin, an 11.x install could read a local-currency session, `_validate_checkout` would refuse it, and the customer would pay and get no credits. Stripe charges the merchant 0% for Adaptive Pricing; the customer pays the 2–4% conversion. Sources: Stripe's Adaptive Pricing docs and the basil changelog entry "Adds presentment details for Adaptive Pricing", read 2026-12-07. The test walkthrough in `docs/stripe-setup.md` includes a local-currency purchase to confirm it against the real API.
- **Promotion codes, Stripe Tax and other discounts would break fulfillment.** `_validate_checkout` requires `amount_total` to equal the pack price exactly. A discounted or tax-added session would be charged and then refused, so the customer pays and gets no credits. Keep `allow_promotion_codes` and `automatic_tax` off until that check is changed to compare the pre-discount subtotal.
- **Webhook events.** `process_webhook` acts on five events, now listed once in `stripe_service.WEBHOOK_EVENTS`. A test fails if the dispatch and the list drift apart.
- **Stripe library.** `requirements.txt` pins `stripe>=11,<13`, but the main checkout's `.venv` does not have it installed. Run `pip install -r requirements.txt` before the first test-mode purchase.

## Recommendations

1. Keep the packs and the 1.35 multiplier for launch. The worst case is 12.8% margin per credit before free credits.
2. Decide the rewards economics before turning `SX_REEL_REWARDS_ENABLED` on. A heavy viewer can earn about half a $5 pack a month. If that is too much, lower the jackpot odds or make the network cap count credits.
3. Keep starter credits small (for example 50, a few cheap jobs) and treat them as acquisition cost.
4. If tax collection or promotion codes are wanted, change `_validate_checkout` first, as described above.
5. Re-check the fee profiles in `pack_economics.py` whenever Stripe changes its pricing.

## Not built

- Subscriptions ("monthly credit plans" on the deck) are planned, not part of v1 (`docs/outpainting-credits-plan.md`).
- The public pricing page is `/pricing` (footer link). It shows the packs from `/api/billing/catalog` and every credit model priced on a reference clip and photo from `/api/billing/price-examples` (`server/billing/price_examples.py`, the same quote functions a job uses). Buying still happens on `/wallet`.
