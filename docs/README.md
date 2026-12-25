# ECHO Documentation Index

Last updated: 2026-12-25

## Start here

- [Beta Launch Checklist](to-beta.md): open items ranked by priority, release blockers, verification records.
- [Project To-do List](todolist.md): done and open work, feedback triage, the VR Reels execution order.

## Operations

- [Deploy runbook](deploy-runbook.md): production VPS, Cloudflare, alerts, secret escrow.
- [SIT runbook](sit-runbook.md): the staging environment, promotion to `main`, the media backfill.
- [Backup and restore runbook](backup-restore-runbook.md)
- [Incident response](incident-response.md)
- [Moderation runbook](moderation-runbook.md)
- [Local staging](local-staging.md)
- [Manual beta checks](manual-beta-checks.md)
- [Phone app: how to release it](mobile-release.md); how to build and test it is in `mobile/README.md`

## Architecture and design

- [Storage design: what is stored where](storage-design.md)
- [Account security](account-security.md): age check, Terms notice, email change, signed-in devices
- [X-inspired Reels and creator recommendation plan](x-recommendation-system-plan.md)
- [Stereo 3D reels](stereo-3d-reels.md) and [multi-format media](multi-format.md)
- [PRD: VR media formats](prd-vr-media-formats.md), with [user-visible changes](ui-changes-vr-both.md) and [Quest checks](quest-checks-vr-both.md)
- [Three.js VR implementation plan](threejs-vr-implementation-plan.md)
- [Earth zoom map plan](earth-zoom-map-plan.md)
- [Reels 2D player layout](reels-2d-player-layout.md)
- [Paper & Ink theme switch plan](paper-ink-theme-switch-plan.md), [Paper & Ink in VR: design](paper-ink-vr-design.md) and [plan](paper-ink-vr-plan.md)
- [UI beta plan](ui-beta-plan.md) and [UI open items](ui-open-items.md)
- Current plans and specs: `docs/superpowers/plans/` and `docs/superpowers/specs/`

## Reviews and investigations

- [Security review 2026-11-16](security-review-2026-11-16.md)
- [Site and VR review 2026-11-12](site-and-vr-review-2026-11-12.md)
- [VR playback review](vr-playback-review.md), [VR reels playback investigation](vr-reels-playback-investigation.md) and [VR playback reverse engineering](vr-playback-reverse-engineering.md)
- [Performance and latency profile 2026-10-29](performance-latency-profile-2026-10-29.md); probe runs in `docs/perf-probes/`
- [Browser matrix](browser-matrix.md) and [accessibility pass](accessibility-pass.md)
- [Reel Packs implementation investigation](reel-packs-implementation-investigation.md)
- [Funding in Vietnam 2: VR Reels investigation](funding-in-vietnam-2-vr-reels-investigation.md)
- [VR outpaint 180°/360° next steps](vr-outpaint-180-360-next-steps.md) and [RunPod inference run](vr-outpaint-inference-runpod.md)

## Reference

- `docs/Fal-ai-docs/`: copies of fal.ai model pages; `tests/test_pricing_docs.py` reads them.
- `docs/images/`: screenshots used by the root `README.md`.
- `docs/upload-redesign/`: upload page mockups.

## Archive

`docs/archive/` holds finished plans, progress trackers and investigations, kept as history. Paths written inside them are as they were when written. Moved there 2026-12-09: the messaging, profile, credits, tag-explore and Earth trackers, the v8.3 and v8.4 VR plans, the VR black-squares investigation, the stereo 3D fix plan, the ui-beta record, and the shipped SIT, public-hardening and private-posts plans and specs.

Deleted 2026-12-09 (still in git history): the UI critique, redesign, palette and Paper & Ink galleries (`docs/ui-skill-check/`, `docs/redesign-compare/`, `docs/palette-test/`, `docs/paper-ink/`, with `scripts/capture_palettes.cjs`), and the early `rework_progress_report.md`, `webxr_reels_review.md`, `implementation_plan.md`, `design-system-sync.md` and `ui-consistent-verification.md`.
