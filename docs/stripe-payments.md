# How Stripe payments work

A user buys a credit pack with Stripe Checkout, and the backend grants the credits only when Stripe's webhook confirms the payment. Refunds and disputes take the credits back. This doc explains the flow. Setup and the test walkthrough are in `docs/stripe-setup.md`; prices and margins are in `docs/stripe-pricing-review.md`.

## The pieces

| Piece | Where |
|---|---|
| Packs: $5 = 500, $10 = 1,050, $25 = 2,750 credits; one Stripe Price each | `server/billing/stripe_service.py` `CREDIT_PACKS`, env `SX_STRIPE_PRICE_500/1050/2750` |
| Start a Checkout | `POST /api/billing/checkout-session` → `create_checkout` |
| Webhook | `POST /api/billing/webhooks/stripe` → `process_webhook` |
| Events handled | `stripe_service.WEBHOOK_EVENTS` (five events, below) |
| Purchase record, one per Checkout Session | table `stripe_purchases` |
| Every webhook event seen | table `stripe_events` |
| Credit movements | `credit_ledger_entries` via `grant_credits` / `debit_credits` in `server/billing/service.py` |
| Buy buttons, return messages, history | `web/src/pages/WalletPage.jsx` (`/wallet#add-credits`) |
| Public prices | `web/src/pages/PricingPage.jsx` (`/pricing`), links to the wallet |
| Create Prices and the webhook endpoint | `scripts/stripe_setup.py` |

## Buying a pack

1. The user clicks a pack on `/wallet`. The browser calls `POST /api/billing/checkout-session` with the `pack_id`. The route needs a signed-in user, a CSRF token, an allowed origin, `SX_STRIPE_ENABLED=1` and `SX_PUBLIC_BASE_URL`.
2. `create_checkout` creates a Stripe Checkout Session in `mode=payment` with the pack's Price. It puts `echo_user_id` and `echo_pack_id` in the session and PaymentIntent metadata, and sets the return URLs to `/wallet?checkout=success` and `/wallet?checkout=cancelled`. It saves a `stripe_purchases` row with status `created`, then sends the browser to Stripe.
3. The user pays on Stripe's page. Nothing is granted yet.
4. Stripe sends `checkout.session.completed` to the webhook. The webhook re-reads the session from Stripe and checks it (next section). If the payment status is `paid`, it grants the pack's credits and marks the purchase `fulfilled`.
5. Stripe sends the browser back to `/wallet?checkout=success`. The page says "Payment received…" and polls the wallet four times over about 15 seconds, because the webhook can arrive a moment later. Cancel returns to `/wallet?checkout=cancelled` and shows "Checkout cancelled — you were not charged."

The return URL proves nothing; only the webhook grants credits.

## What the webhook checks before granting

`_validate_checkout` re-fetches the session from Stripe instead of trusting the event body, then requires:

- metadata names a known user and pack;
- the line item's Price is the Price configured for that pack;
- `amount_total` equals the pack price exactly, in cents;
- `currency` is `usd`.

If any check fails, the event is refused and no credits are granted. Because the amount must match exactly, **promotion codes, Stripe Tax or any discount would make a paid purchase fail**. Keep them off until `_validate_checkout` compares the pre-discount subtotal.

**Local currency (Adaptive Pricing)** is on by default in Stripe, so a buyer in Vietnam sees VND. The session still reports `usd` and the pack amount; the local amount is only in `presentment_details`. Verified in test mode on 2026-12-07.

## The five events

| Event | What happens |
|---|---|
| `checkout.session.completed` | Grant if `paid`. If not yet paid (bank debit), the purchase becomes `pending`. |
| `checkout.session.async_payment_succeeded` | A delayed payment cleared: grant, `fulfilled`. |
| `checkout.session.async_payment_failed` | A delayed payment failed: `failed`, nothing granted. |
| `charge.refunded` | Revoke credits in proportion to the refunded amount. |
| `charge.dispute.created` | Revoke credits in proportion to the disputed amount (usually all of it). |

## Purchase statuses

```
created ──> pending ──> fulfilled ──> partially_reversed ──> reversed
              │              └──────────────────────────────> reversed
              └──> failed
```

`reversed` is final: a late completed event never turns it back into `fulfilled`.

## Refunds and disputes

- Revoked credits = `ceil(pack credits × refunded cents / pack cents)`, counted over all refunds so far. So a 250¢ refund on the $5 pack revokes 250 credits, and the total never exceeds the pack.
- The debit is allowed to push the wallet below zero (the user may have spent the credits). A negative wallet blocks new credit-paid jobs until it is topped up.
- Stripe keeps its processing fee on a refund and adds a dispute fee. Those are lost; the credits come back but the fee does not.
- In the wallet history, purchases and disputes are under **Payments**, refunds under **Usage**.

## Never twice, any order

- **Duplicate events.** Each event ID is stored in `stripe_events` with a hash of the body. A repeat of a processed event returns `duplicate: true` and does nothing. The same ID with a different body is refused.
- **Duplicate grants.** The grant uses the ledger key `stripe-checkout:<session id>`, so one session grants once even if `completed` and `async_payment_succeeded` both arrive. Each reversal uses `stripe-reversal:<purchase id>:<event id>`.
- **Out of order.** A refund or dispute can arrive before the completed event (it did in the live dispute test). The handler then looks the session up from Stripe, fulfills it first and revokes. The late completed event finds the purchase reversed and grants nothing.
- **Failures.** If processing throws, the event row is marked `failed` with the error, the webhook answers 400 and Stripe retries. A retry of a failed event is processed again.

## Security

- The webhook verifies the `Stripe-Signature` header against `STRIPE_WEBHOOK_SECRET` on the raw body. Anything unsigned is refused with 400.
- The body is capped (`SX_STRIPE_WEBHOOK_MAX_BYTES`, 1 MB) and rate-limited per IP (`SX_STRIPE_WEBHOOK_RPM`, 120/min).
- The user and pack come from metadata the server wrote, and the amount from Stripe's own session, so the browser cannot change what is granted.

## Config

| Variable | Purpose |
|---|---|
| `SX_CREDITS_ENABLED`, `SX_STRIPE_ENABLED` | Both on to show and allow buying |
| `STRIPE_SECRET_KEY` | `sk_test_…` in test mode, `sk_live_…` in production |
| `STRIPE_WEBHOOK_SECRET` | `whsec_…` from the endpoint (or from `stripe listen` locally) |
| `SX_STRIPE_PRICE_500`, `_1050`, `_2750` | Price IDs printed by `scripts/stripe_setup.py` |
| `SX_PUBLIC_BASE_URL` | Origin for the Checkout return URLs |

## When a payment looks wrong

1. Find the purchase: `stripe_purchases` by `checkout_session_id` (`cs_…`) or `payment_intent_id` (`pi_…`, shown in the Stripe Dashboard).
2. Check its events: `stripe_events` rows with `status=failed` carry the error. Common ones: "Checkout amount does not match" (a discount or tax was added), "Checkout price does not match" (a Price ID env var is wrong).
3. Check the Stripe Dashboard → Developers → Webhooks → the endpoint's deliveries. Fix the cause, then press **Resend**; the event is processed again.
4. Check the user's ledger in `credit_ledger_entries` (sources `purchase`, `refund`, `dispute`).

## Changing a pack

A Stripe Price cannot change its amount. To change a pack, edit `CREDIT_PACKS`, run `scripts/stripe_setup.py` to create new Prices (lookup key `echo_credits_<pack>_usd<cents>`), and set the new IDs. Purchases already made keep the credits they were granted. Update the deck and `docs/stripe-pricing-review.md`, which quote the current packs.
