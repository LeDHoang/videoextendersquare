# Stripe setup: from login to a test purchase

Everything on the code side is built: packs, Checkout, the webhook, refunds and disputes, the wallet page. This runbook is the part that needs a Stripe account. Do it in **test mode** first. How the payment flow works is in `docs/stripe-payments.md`; pricing background is in `docs/stripe-pricing-review.md`.

## 1. Install the Stripe library and CLI

```bash
.venv/bin/pip install -r requirements.txt
```

```bash
brew install stripe/stripe-cli/stripe
```

```bash
stripe login
```

## 2. Get a test secret key

In the Stripe Dashboard, switch to test mode, then open Developers > API keys and copy the secret key (`sk_test_...`). A restricted key also works if it can write Products, Prices and Webhook Endpoints. Never commit the key.

`stripe login` only authorizes the CLI (`stripe listen`, `stripe refunds`, `stripe events resend`). It keeps its own key in the macOS Keychain, so the setup script and the backend still need this Dashboard key.

## 3. Create the pack Prices

Dry run first. It prints the plan and calls nothing:

```bash
.venv/bin/python scripts/stripe_setup.py
```

Then create the Prices:

```bash
STRIPE_SECRET_KEY=sk_test_... .venv/bin/python scripts/stripe_setup.py
```

It creates one one-time USD Price per pack in `CREDIT_PACKS` ($5.00, $10.00, $25.00), each with its own Product. It prints the three `SX_STRIPE_PRICE_*` lines to paste. A rerun finds the Prices by lookup key and creates nothing. It refuses a live key unless you pass `--live`.

## 4. Local env

Add to the env the local server reads (`.env` in the main checkout):

```bash
SX_CREDITS_ENABLED=1
SX_STRIPE_ENABLED=1
STRIPE_SECRET_KEY=sk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...          # from `stripe listen`, step 5
SX_STRIPE_PRICE_500=price_...
SX_STRIPE_PRICE_1050=price_...
SX_STRIPE_PRICE_2750=price_...
SX_PUBLIC_BASE_URL=http://localhost:5173
SX_SECURITY_SECRET=<random, 32+ chars>
SX_FAL_KEY_ENCRYPTION_KEY=<random, 32+ chars, not the same as above>
```

Without a real `SX_SECURITY_SECRET` and `SX_FAL_KEY_ENCRYPTION_KEY`, every billing route returns 503 `BILLING_MISCONFIGURED`. Generate each with `python3 -c "import secrets; print(secrets.token_urlsafe(32))"`. Leave `SX_REEL_REWARDS_ENABLED` off until the rewards decision in the review is made.

## 5. Forward webhooks to the local server

```bash
stripe listen --forward-to localhost:8000/api/billing/webhooks/stripe --events checkout.session.completed,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed,charge.refunded,charge.dispute.created
```

It prints a `whsec_...` signing secret: put it in `STRIPE_WEBHOOK_SECRET`, then start the app with `make dev`. These five events are `stripe_service.WEBHOOK_EVENTS`, the ones `process_webhook` acts on.

Do not test with `stripe trigger checkout.session.completed`. Its fixture session has no ECHO pack metadata and no pack Price, so the webhook refuses it (`Checkout metadata is missing or invalid`). Use real Checkout sessions from the app, as below.

## 6. Test walkthrough

Sign in, open `/wallet` and buy packs with Stripe's test cards (any future expiry, any CVC). After each step, check the balance and history on `/wallet` and the `stripe_purchases` row.

| Case | How | Expect |
|---|---|---|
| Purchase | Buy $5 with `4242 4242 4242 4242` | +500 credits, purchase `fulfilled` |
| Duplicate event | `stripe events resend <evt_id of the completed event>` | No second grant; the webhook answers `duplicate: true` |
| Partial refund | `stripe refunds create --payment-intent <pi_...> --amount 250` | −250 credits (pro rata, rounded up), purchase `partially_reversed` |
| Full refund | Refund the rest in the Dashboard | Revoked up to the pack's 500 in total, purchase `reversed` |
| Dispute | Buy with `4000 0000 0000 0259` | `charge.dispute.created` revokes the pack, purchase `reversed` |
| Delayed payment | Turn on US bank account (ACH) in Settings > Payment methods, then pay with Stripe's test bank account | `pending` first, credits only after `async_payment_succeeded` |
| Local currency | With Adaptive Pricing on (Settings > Payments), open Checkout from a non-US location (or pick another currency on the Checkout page) and pay with `4242 4242 4242 4242` | +500 credits; the session still shows `currency=usd`, `amount_total=500` |
| Cancel | Click back on the Checkout page | "Checkout cancelled — you were not charged.", no purchase granted |

Out-of-order delivery is covered by `tests/test_stripe_billing.py`. It also happens live: with the dispute card, `charge.dispute.created` can arrive before `checkout.session.completed`. The handler then fulfills from the Checkout Session first and revokes once; the late completed event grants nothing.

This walkthrough is the open item "Stripe CLI live webhook walkthrough" in `docs/todolist.md`. Record the results there.

## 7. Production (after test mode passes)

1. Run `scripts/stripe_setup.py --live --webhook-url https://echomultiverse.com/api/billing/webhooks/stripe` with the live key. It creates the live Prices and the webhook endpoint with the five events, and prints `STRIPE_WEBHOOK_SECRET` once; Stripe does not show it again.
2. Set the printed values, `SX_PUBLIC_BASE_URL=https://echomultiverse.com`, and the flags on the VPS.
3. Clear the other gates in `docs/to-beta.md` ("Before paid features") first: refund policy at the point of purchase, dispute runbook, fal spend alerts, rewards economics.

Do not turn on promotion codes or Stripe Tax for Checkout: the webhook would refuse the discounted or taxed amount after the customer has paid (see the review).
