# Credits review before extend-plus goes to dev

Reviewed 2026-12-07: branch `extend-plus` (`4634f93e`, 50 commits on `origin/dev` `084e7528`) merged with `feat/stripe-ready-pricing`. It covers every job that spends credits (Extend, Upscale, Extend+), how credits move, and how ECHO's own spend on fal and the GPU platform should be handled. How a Stripe payment works is in `docs/stripe-payments.md`; pack margins are in `docs/stripe-pricing-review.md`; the Extend+ GPU path is in `docs/extend-plus-gpu-inference.md` (on `extend-plus`).

## Test results

| Check | Result |
|---|---|
| Merge `feat/stripe-ready-pricing` into `extend-plus` | Clean, no conflicts |
| Backend `pytest tests` on the merge | 2139 passed, 27 skipped, 1 failed: `test_rate_limiter.py::test_shared_limit_holds_across_real_processes`, passes alone (timing under load) |
| Web `vitest` on the merge | 878 passed, 1 failed: `StaffConsole.test.jsx` "searches and opens a user", passes alone (timing under load) |
| `vite build` on the merge | OK |
| Stripe test-mode walkthrough (stripe branch) | Passed; see `docs/todolist.md` 2026-12-07 |
| Extend+ money audit | 9 throwaway repro tests, all reproduce; existing Extend+ suites (89 tests) pass |

Neither flaky test touches billing.

## What each job costs today

Reference clip: 10 s vertical 1080×1920 at 30 fps; reference photo 1080×1920. Charge per stage = `ceil(provider cost × 1.35 × 100)` credits, 1 credit = $0.01.

| Job | Model | Credits | Price |
|---|---|---|---|
| Widen a video | LTX 2.3 Quality 720p | 41 | $0.41 |
| | LTX 2.3 Quality + LoRA 720p | 46 | $0.46 |
| | MiniMax H3 Max Reframe 768p | 108 | $1.08 |
| | LTX 2.5 Reframe 1080p | 270 | $2.70 |
| | Luma Ray 3.2 Reframe 1080p | 486 | $4.86 |
| Upscale a video | Bytedance Upscaler 2K | 20 | $0.20 |
| | SeedVR2 Video 1080p | 84 | $0.84 |
| Widen a photo | Image Apps Outpaint | 10 | $0.10 |
| Upscale a photo | Clarity Upscaler | 34 | $0.34 |
| Extend+ 4K 180° | our GPU, any clip of 1–15 s | 100 | $1.00 |

The fal jobs follow fal's live price (`server/fal_prices.py`), so their margin per credit holds as long as the quote equals what fal bills (`docs/stripe-pricing-review.md`). Extend+ is a fixed `price_usd` of $0.74 in `core/models.py` `VIDEO_EXTEND_PLUS`; the fal sync leaves it alone.

## How credits move

| | fal jobs (Extend, Upscale) | Extend+ |
|---|---|---|
| Who pays | credits, or the user's own fal key (BYOK, no credits) | credits only |
| Quote | locked 10 min, bound to the file's fingerprint and the parameter hash | same; the trim is clamped to 1–15 s and the price is flat |
| Hold | reserved at submit (`create_billing_job`) | same |
| Capture | per stage, when fal reports the stage done | once, in `settle._deliver`, before the job turns complete |
| Release | a failed or cancelled stage; the reaper releases stale holds | any failure, cancel or expiry, in `settle._release` |
| Result gate | — | download, publish and result reads are refused until captured (`result_withheld`) |

Checked and fine: a result is never delivered without capture (a crash after the public copy is released after 10 min and the copy deleted); a stage is never captured twice or captured and released; the reserved amount is always the quote's; a trim past the clip's end or a clip under 1 s gets no quote; a Stripe refund that drives the wallet negative still lets a held job capture, and the negative wallet blocks the next job.

## Extend+ margin

**Decision 2026-12-07:** keep 100 credits for now and move to a cheaper GPU platform to bring the cost down. Re-check this table with that platform's price.

**Update 2026-12-11:** on Modal H100 the price follows the clip length: a start-up part plus a part per second (26 credits for 1 s up to 85 for 15 s, with a 30 s idle window). The table below is the old flat price; see `docs/extend-plus-gpu-inference.md` §7.

Net revenue for 100 credits after Stripe's fee is $0.849–$0.910 (worst: $25 pack, international card; best: $5 pack, US card). GPU cost of one 15 s 4K clip (`docs/vr-outpaint-inference-runpod.md`, run times 451 s H100, 667 s PRO 6000):

| Platform | No cold start | With a 2 min cold start |
|---|---|---|
| RunPod Serverless flex, H100 ($5.89/h) | $0.74 → margin +$0.11 to +$0.17 | $0.93 → margin **−$0.09 to −$0.02** |
| RunPod Serverless flex, PRO 6000 ($3.69/h) | $0.68 → +$0.17 to +$0.23 | $0.81 → +$0.04 to +$0.10 |
| RunPod pod, H100 ($4.39/h) | $0.55 → +$0.30 to +$0.36 | $0.70 → +$0.15 to +$0.21 |

Not in these numbers, and each one makes it worse: a failed run (refunded in full, GPU still paid), a retry (up to 2 runs for one charge), warm workers, the idle timeout after each job, and the GPU bucket storage. At 100 credits on H100 serverless, Extend+ loses money whenever a worker starts cold. Options:

1. **Raise the price.** `price_usd = "1.11"` gives 150 credits ($1.50), covering a cold start plus about one failed run in ten. Change `VIDEO_EXTEND_PLUS` and the deck together.
2. **Keep 100 credits and run on the PRO 6000** (users wait about 11 min instead of 7.5). Thin margin; any failure eats it.
3. **Keep 100 credits and keep a warm H100** only in busy hours (`SX_EXTEND_PLUS_WARM`). Pays off only with steady demand: an idle warm worker costs its hourly price with no revenue.

Free credits can pay for Extend+ too: a heavy rewards viewer earns about 250 credits a month (2.5 clips), and new accounts get a 100-credit daily cap (one clip a day). Decide this before opening Extend+ beyond admins.

## How ECHO's own provider spend should work

Users pay ECHO in credits; ECHO pays fal and the GPU platform from prepaid balances. The two sides are not linked, so each provider account needs its own guard:

- **fal:** keep a prepaid balance with auto top-up and fal's spend alerts (open gate in `docs/to-beta.md`). Compare fal's dashboard against the `cloud_generation_stages` provider cost for a week before launch.
- **GPU platform (RunPod):** keep a prepaid balance with a low-balance alert and auto-pay, and set an account spend limit above `SX_EXTEND_PLUS_DAILY_USD`. If the balance runs out, workers stop; jobs then time out and refund.
- **`SX_EXTEND_PLUS_GPU_USD_PER_H`** must equal the real per-hour price of the endpoint's GPU (flex price for flex workers). Unset, nothing is counted and the daily ceiling never trips (bug 4).
- **`SX_EXTEND_PLUS_DAILY_USD`** is a soft ceiling on recorded job time, not on the provider bill (bugs 3 and 4). Check the RunPod bill against `extend_plus_jobs.provider_cost_microusd` daily during the beta.

## Bugs found

All reproduce on `extend-plus` (tests in the session scratchpad). None lets a user get work without paying; all cost ECHO money or leave credits held.

| # | Severity | Where | What |
|---|---|---|---|
| 1 | High, **fixed on `extend-plus`** | `dispatcher.py` `_warm` | Warm workers are never scaled back to 0: not when `SX_EXTEND_PLUS_ENABLED` goes off, not when `SX_EXTEND_PLUS_WARM` is cleared, not on the spend pause, not when the dispatcher stops. The endpoint keeps billing its last N workers. Fix: set 0 in each of those cases and on shutdown. `tests/test_extend_plus_dispatcher.py:650` asserts the current behaviour and must change too. |
| 2 | High, **fixed on `extend-plus`** | `dispatcher.py` `_submit` | If the provider accepts a submit but the reply is lost, the job stays `submitting` with no remote id and the next tick submits again. The first run is never cancelled or costed. Fix: before resubmitting, look up an existing run for this job id on the provider (tag the run with it) and adopt or cancel it; use an idempotency key instead where the provider has one. |
| 3 | Medium | `dispatcher.py` `_record_cost` | Recorded GPU time misses image pull and container start, the idle timeout, warm workers, orphaned runs and runs whose cancel failed. The ceiling is checked only before a claim, cost is booked only when an attempt ends, and retries skip both the pause and the ceiling. So the daily ceiling can be overshot. **Fixed 2026-12-24:** a submitted or running attempt counts at its worst case (the 40 min run deadline plus the idle tail, $3.73 at $5.53/h), and a first attempt and a retry both obey the pause and the ceiling. No room for one more run after the booked spend: dispatch pauses (`daily_spend`). Only runs in flight take the room: it waits for their real cost. A lost submit, and a run whose cancel failed, is booked too. |
| 4 | Medium, **fixed on `extend-plus`** | `dispatcher.py` startup | With a real backend and `SX_EXTEND_PLUS_GPU_USD_PER_H` unset, only an error is logged; the ceiling is silently off. Fix: refuse to start, as for an unset backend. |
| 5 | Medium | `runtime.py` reaper | Holds on Extend+ jobs are released only by the dispatcher. With `SX_EXTEND_PLUS_ENABLED=1` but no dispatcher running (profile off, backend unset), submits are accepted and up to `SX_EXTEND_PLUS_MAX_QUEUED` holds stay reserved until a dispatcher runs. Fix: refuse submits when the dispatcher is not alive (heartbeat), or let the reaper expire queued jobs past their deadline. **Fixed 2026-12-24:** the dispatcher writes a heartbeat each tick, and a submit is refused (503 `EXTEND_PLUS_OFFLINE`, nothing held) when it is over 5 min old. Refusing was chosen over expiring because the user learns at once instead of waiting an hour; a deploy restart stays under 5 min. Jobs queued before the dispatcher died keep their hold until it is back. |
| 6 | Low | `dispatcher.py` validation | A validation failure always retries, then refunds in full. A source whose header claims more frames than it has fails every time: two full GPU runs for 0 credits, repeatable 3 at a time per user. Fix: do not retry a deterministic validation failure, or count frames before the quote. **Fixed 2026-12-24:** both. Files that fail validation end the job with a refund and no second run; a check that could not read a file is repeated instead. The quote reads the packets of the staged clip, so a file cut short is priced and run at the length it really holds. |
| 7 | Low | `settle._deliver` | The GPU bucket's `extend-plus/<id>/` (source and attempt outputs) is never deleted after success. The design (`docs/superpowers/specs/2026-12-06-extend-plus-design.md`) relies on a 7-day lifecycle rule on the bucket, but `docs/deploy-runbook.md` does not create it. Add the rule when the real bucket is made. **Fixed 2026-12-11:** `_deliver` deletes it once the job is complete; the rule is still a good backstop. |
| 8 | Low | `routers/extend_plus.py` cancel | A cancel accepted just before validation is ignored: the job completes and is charged although the API answered `cancel_requested: true`. Either honour it or tell the user it came too late. **Fixed 2026-12-24:** one conditional `UPDATE` in the cancel route and a row lock in the dispatcher put one of the two first. An accepted cancel (202) is never charged; a late one gets 409 `EXTEND_PLUS_FINALIZING` or `EXTEND_PLUS_FINISHED`. |

## Offline drive (no money spent)

On 2026-12-07 both pipelines were driven end to end on the merge of `extend-plus` (`12d7c05d`) and `feat/stripe-ready-pricing`: the real app, real HTTP routes in the web app's order, real job threads and workers, real billing and a fresh database. Only the providers were fakes: a fake `fal_client`, the Extend+ `FakeBackend` writing real 4K HEVC files to a fake S3, and `grant_credits` in place of a Stripe purchase. A network guard confirmed nothing left the machine. Both drivers were re-run and gave the same results. Adding credits was checked separately in the browser on the same build: a $5 Stripe test-mode purchase, paid in VND, added 500 credits.

| Pipeline | Checks | Pass | Fail |
|---|---|---|---|
| fal jobs (Extend, Upscale, images, BYOK, user errors, restarts) | 25 | 25 | 0 |
| Extend+ on the fake GPU (platform errors, user errors, cancel, spend ceiling, reversal, restarts) | 40 | 40 | 0 |

Passing: every success charges exactly the quote once; insufficient credits (402), expired, reused or tampered quotes (409) and the daily cap (429) hold nothing; cancel while queued refunds; BYOK moves no credits; a negative wallet blocks new jobs; Extend+ refunds 100 on every platform error (fatal, provider failure, no capacity, timeout, bad output, auth, refused, lost reply) and never delivers before capture; a reversal while a job holds credits still captures it.

The first fal run passed 19 of 24. After the fixes below (`extend-plus` `a98aa48e`), the re-run on a fresh merge passed 25 of 25.

### fal bugs found (already on `dev`; F1 to F4 fixed on `extend-plus` in `a98aa48e`)

| # | Severity | Where | What | Status |
|---|---|---|---|---|
| F1 | High | `pipeline/video_worker.py` `poll_job_status`, `server/billing/runtime.py` reconcile | fal_client 1.0 reports a failed request as `Completed(error=...)`, never a `Failed` class, and `handler.get()` then raises. The worker's failure branch never runs and the reconcile keeps retrying `get()`. The credits stay reserved forever. Fix: treat `Completed` with `error` as failed in both places, and release when `get()` returns a 4xx. | Fixed. A 401, 403, 408, 429 or 5xx from `get()` stays pending in reconcile. |
| F2 | High | `pipeline/video_worker.py` (capture before `fetch_fal_result`), same in `image_worker.py` | The stage is captured as soon as fal says completed, before the result is downloaded. A failed download charges the user for nothing. Fix: capture after the result file is saved, or release when the download fails. | Fixed. The stage is captured after the file is saved, and released if the URL is missing or the download fails. |
| F3 | Medium | `pipeline/video_worker.py` poll timeout | A job that hits the 30 min poll timeout fails, but its stage stays `submitted` with no fal cancel. The credits stay held, and are captured later if fal finishes, for a job the user saw fail. Fix: cancel the fal request and release the stage on timeout. | Fixed. If fal refuses the cancel, the stage stays `submitted` and reconcile settles it, so the user pays if fal finishes. |
| F4 | Medium | `server/billing/runtime.py` `reap_stale_reservations` | After a restart, a `reserved` stage behind a captured one (two-stage job) is never released, because the reaper releases reserved stages only when every stage is reserved. Fix: release any `reserved` stage of a stale billing. | Fixed. The reaper releases it only when no stage is still at fal and the job no longer runs in this process. |
| F5 | Policy | stage 2 failure, cancel during stage 1 | The user pays for a finished stage 1 when stage 2 fails or after cancelling while stage 1 runs, and gets no output. Decide whether that is fair; cancel also sends no fal cancel. | Decided: a stage fal received is charged; a stage cancelled before fal got it is released. This is the current behaviour, so no code change. |

### Extend+ notes from the drive

- A trim over 15 s is clamped to 15 s with no message (`extend_plus_parameters`); the price is right but the user is not told.
- An orphan run that lands after `SUBMIT_LOST` is not counted in the daily spend (**fixed 2026-12-24:** the wall clock since the submit is booked), and its files land after the cleanup (presigned PUT links live 40 min, the give-up is at 30 min).
- After an auth error the dispatcher pauses but still retries the submit once at once; the job fails instead of waiting for the unpause. The user is refunded either way. **Changed 2026-12-24:** the retry is gone, the job fails at once.
- The spend ceiling can be passed by up to one full run per running slot (runs in flight are not stopped). **Fixed 2026-12-24** (bug 3).

### Settlement races on PostgreSQL (2026-12-24)

`tests/test_settlement_race.py` runs capture, release, refund and the reaper on one reservation from separate connections (CI job `postgres`; it skips without `SX_TEST_POSTGRES_URL`). It found three bugs, all fixed:

- A failure that lost the race to a capture still marked the stage `failed`: the user was charged and the result was withheld.
- Two stages of one job settling together lost one of the two updates of the job's captured or released total.
- A refund and a dispute of one payment arriving together revoked the same credits twice.

## Gaps from the merge

- **`/pricing` lists Extend+** (fixed): a "Make a 180° VR video" row at its real quote, 100 credits ($1.00). It shows only while `SX_EXTEND_PLUS_ENABLED` is on and Extend+ access is `all`.
- **No real GPU backend.** `server/extend_plus/backends` has only `fake`. The worker image has not been built and no model bundle is published. The live GPU test below needs those first. **Superseded 2026-12-11:** `ModalBackend` (`backends/modal.py`) and the Modal worker `vrop-extend-plus` exist and ran end to end from a laptop; the RunPod image and R2 bundle are not used on that path (`docs/extend-plus-gpu-inference.md` §1).
- **Sign-up from `/pricing` lands on `/reels`** after email verification, not `/wallet#add-credits`. Kept as is by decision.
- **Wallet history** shows refunds under Usage and disputes under Payments (already on `dev`).

## Before the live test

1. Bugs 1, 2 and 4 are fixed on `extend-plus`: warm workers scale to 0, a lost submit is never sent twice (adopted or refunded as `SUBMIT_LOST`), and a real backend will not start without both spend variables. A real backend must raise `BackendError(refused=True)` only when the provider surely did not take a submit. Decide the Extend+ price.
2. Build the RunPod backend, the worker image and the model bundle (`docs/extend-plus-gpu-inference.md` sections 5, 8, 10).
3. Stripe live: run `scripts/stripe_setup.py --live --webhook-url https://echomultiverse.com/api/billing/webhooks/stripe`, set the printed env on the VPS (`docs/stripe-setup.md` step 7).
4. Env on the VPS: `SX_CREDITS_ENABLED=1`, `SX_STRIPE_ENABLED=1`, `SX_EXTEND_PLUS_ENABLED=1`, `SX_EXTEND_PLUS_BACKEND`, `SX_EXTEND_PLUS_GPU_USD_PER_H` (real endpoint price), `SX_EXTEND_PLUS_DAILY_USD` (e.g. 10), `SX_EXTEND_PLUS_WARM` unset, Extend+ access `admin`.
5. RunPod: endpoint with 0 min workers, low-balance alert on.
6. fal bugs F1 to F4 are fixed on `extend-plus`. The reaper no longer releases a job that is still queued or running in this process, however old its reservation is.

## Live test plan (whole pipeline)

Use one admin account. Record each result in `docs/todolist.md`.

| # | Step | Expect |
|---|---|---|
| 1 | Buy the $5 pack with a real card | +500 credits; `stripe_purchases` `fulfilled`; Stripe live webhook 200 |
| 2 | Widen a short video with LTX 2.3 | Quote = charge; fal dashboard cost × 1.35 ≈ credits charged |
| 3 | Upscale a photo with Clarity | Same check |
| 4 | Extend+ a 15 s flat clip (cold worker) | 100 credits held, then captured; 4K 180° master plays; `gpu_seconds` and `provider_cost_microusd` set; RunPod bill for that run ≈ recorded cost plus cold start |
| 5 | Extend+ again while the worker is warm | Shorter run; cost recorded |
| 6 | Extend+ and cancel while queued, and once while running | Credits back both times; the RunPod run is cancelled |
| 7 | Extend+ with a 3D or 360° source | Refused before any hold |
| 8 | Set `SX_EXTEND_PLUS_DAILY_USD` below today's spend, submit | Dispatch pauses; the job expires and refunds; admin unpause works |
| 9 | After 10 min idle, check RunPod | 0 workers running |
| 10 | Refund the $5 purchase in the Stripe Dashboard | Unspent credits revoked; spent credits leave the wallet negative and block new jobs |
| 11 | Compare the RunPod and fal bills with the recorded costs at the end of the day | Within a few percent; note the gap |
