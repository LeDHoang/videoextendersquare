# CLAUDE.md

Behavioral guidelines to reduce common LLM coding mistakes. Merge with project-specific instructions as needed.

**Tradeoff:** These guidelines bias toward caution over speed. For trivial tasks, use judgment.

## 0. This repository (ECHO)

File placement, test commands and key docs: @AGENTS.md

What reading the code will not tell you:

- **Branches.** `dev` is the trunk: work merges there, and a push deploys SIT. `main` is production: a push deploys prod, and only a commit that already passed CI on `dev` (`.github/workflows/ci.yml`, `deploy/deploy.sh`). `marketing/` (ads, reels, decks) exists only on the `marketing` branch. Local `main` and `dev` refs go stale: compare against `origin/dev` after `git fetch`.
- **Old checkouts.** `.claude/worktrees/` holds dozens of old worktrees, each with its own `CLAUDE.md`. Never read them as current code. They are git-excluded, so `rg` and `git ls-files` skip them; `find` and `ls -R` do not.
- **Four processes, one image** (`compose.yaml`, `deploy/entrypoint.sh`): `app` (the one writer: jobs, staged uploads, timers), `app-read` (`SX_ROLE=reader`, GET routes only, see `server/read_routes.py`), `media-worker` (video copies), `gpu-dispatcher` (Extend+ on Modal). State kept in process memory exists only in `app`.
- **The Reels/VR player is not React.** It is `ui/assets/reels.html` plus `ui/assets/webxr_vr.js` and the other `ui/assets/*.js`, filled and served by `server/routers/reels.py` (`/api/reels/player-inline`). `web/src/components/ui/ReelsPlayer.jsx` only mounts it. `ui/` is otherwise the legacy Streamlit UI.
- **Noise when searching:** `docs/archive/` (old paths), `docs/perf-probes/` (300+ run logs), `ComfyUI/`, `.agents/skills/`, `runpod-abc-*/`.

For "where does X happen", load the `repo-map` skill (`.claude/skills/repo-map/SKILL.md`). For a broad read-only search, use the `repo-explorer` agent: it starts with that map; the built-in Explore agent starts without this file.

## 1. Think Before Coding

**Don't assume. Don't hide confusion. Surface tradeoffs.**

Before implementing:
- State your assumptions explicitly. If uncertain, ask.
- If multiple interpretations exist, present them - don't pick silently.
- If a simpler approach exists, say so. Push back when warranted.
- If something is unclear, stop. Name what's confusing. Ask.

## 2. Simplicity First

**Minimum code that solves the problem. Nothing speculative.**

- No features beyond what was asked.
- No abstractions for single-use code.
- No "flexibility" or "configurability" that wasn't requested.
- No error handling for impossible scenarios.
- If you write 200 lines and it could be 50, rewrite it.

Ask yourself: "Would a senior engineer say this is overcomplicated?" If yes, simplify.

## 3. Surgical Changes

**Touch only what you must. Clean up only your own mess.**

When editing existing code:
- Don't "improve" adjacent code, comments, or formatting.
- Don't refactor things that aren't broken.
- Match existing style, even if you'd do it differently.
- If you notice unrelated dead code, mention it - don't delete it.

When your changes create orphans:
- Remove imports/variables/functions that YOUR changes made unused.
- Don't remove pre-existing dead code unless asked.

The test: Every changed line should trace directly to the user's request.

## 4. Goal-Driven Execution

**Define success criteria. Loop until verified.**

Transform tasks into verifiable goals:
- "Add validation" → "Write tests for invalid inputs, then make them pass"
- "Fix the bug" → "Write a test that reproduces it, then make it pass"
- "Refactor X" → "Ensure tests pass before and after"

For multi-step tasks, state a brief plan:
```
1. [Step] → verify: [check]
2. [Step] → verify: [check]
3. [Step] → verify: [check]
```

Strong success criteria let you loop independently. Weak criteria ("make it work") require constant clarification.

## 5. Verify Delegated Work Independently

**A side session's "done" is a claim, not proof.**

When a suggested task, side session, subagent or worktree branch reports done, verify it yourself before merging or incorporating its changes:
- **Form:** read the full diff. Check that it is correct and surgical, matches the surrounding style, and has no stray files.
- **Function:** run the tests yourself (`make test`) and exercise the change live (local staging, the endpoint, a screenshot). Check that the reported numbers reproduce.

Report what you checked and what you did not.

---

**These guidelines are working if:** fewer unnecessary changes in diffs, fewer rewrites due to overcomplication, and clarifying questions come before implementation rather than after mistakes.
