# Agent notes (knowledge-base)

## Workflow: subagents for long work, Grok for review

Do **not** burn the main chat context on long multi-file development (enums, Gaussian sweeps, full smoke suites, large refactors). That fills context, slows later turns, and makes the parent agent worse at steering.

1. **Implement via Task subagents** (`generalPurpose` / `explore`) with a tight brief, absolute paths, and a clear done condition. Prefer parallel subagents when workstreams are independent.
2. Parent agent stays thin: decide scope, launch agents, integrate results, ask the user only when blocked.
3. **After** the implementation lands (or after a plan is drafted), run a **Grok review** (`Task` + `model: grok-4.7-high`) on the plan/diff/skill — not as the primary coder.
4. Apply Grok’s P0/P1 amendments, then optionally a short Grok follow-up. Don’t re-do the whole feature in the parent thread.
5. **Before a real Gemini `kb-cli query`**, use Grok to draft the full front-loaded brief (enough paths, diffs, logs, goal, constraints). Pass Grok enough context so Gemini gets enough context. Smokes skip this. Details: `gemini-kb` skill.

Short answers, one-line fixes, and user Q&A stay in the main agent.

## Gemini extension: rebuild → reload → smoke

`npm run build` in `extension/gemini-kb` only updates `dist/`. Chromium keeps the previous SW/content scripts until the **unpacked extension is reloaded**.

1. After any extension code change you will live-test: `npm run build`, then **ask the user to reload** unpacked `extension/gemini-kb/dist` (chrome://extensions → Reload). Do not assume disk hash auto-reload or `chrome.runtime.reload()` already applied.
2. **Hard stop before smokes:** do not enqueue `query` / `list-models` / `page-html` until the user confirms reload (new `contentHash` live). `browsers` alone is not proof the SW is fresh.
3. **Mid-session fixes count too:** if you change extension code *after* a reload (bugfix while diagnosing, sticky-lock patch, etc.), **build again → ask reload → wait for confirm** before any further `kb-cli` enqueue. Never “quick retest” against the previous live SW. Abort any in-flight smoke first (SIGINT/SIGTERM).
4. Confirm the new build is live before diagnosing failures: generation deltas should match current code (e.g. `hard_left_ms` ≈ `--timeout`×1000, not 3×; new fields like `tail_gap` / `scroll_fires` present when expected). Stale signs: old `hard_left`, missing new delta keys, empty `browsers[]` until reload.
5. Popup KB URL must stay `http://127.0.0.1:9099`. Empty `browsers[]` with a healthy serve usually means reload the extension (or fix the popup URL) — not a second `kb serve`.

## Problem reports (`~/.kb-gemini/reports/`)

Full workflow lives in the gemini-kb skill. Short rules for this repo:

1. **On query fail** (`error` / `timeout` / `cancelled`): file `~/.kb-gemini/reports/<UTC-stamp>-<slug>/` **before** retry. Do not auto-create incident dirs from CLI; scratch is `_debug/`. Agents copy into the incident dir.
2. **Inbox:** one incident = one dir with `report.md` plus the evidence pack copied in: `final.json`, `debug.html`, `composer.txt`, `browsers.json`, `build-meta.json`, optional `page.html` if the tab is still open. Never cite `/tmp` as the only evidence.
3. **`report.md` must quote:** UTC timestamp; exact `kb-cli` command; symptom; `fail_diag` keys; relative evidence paths (`./final.json`, `./debug.html`, …); suspected cause; what was tried.
4. **Scratch:** on every query fail the CLI spills under `~/.kb-gemini/reports/_debug/` (`kb-debug-<id>.html`, `kb-composer-<id>.txt`, `kb-fail-diag-<id>.json`, `kb-browsers-<id>.json`, `kb-build-meta-<id>.json`). Copy those into the incident dir when filing. Query fails attach `fail_diag` + HTML even without `--debug`.
5. **Archive:** after fully processing a report (fixed / WONTFIX / duplicate), `mkdir -p ~/.kb-gemini/reports/old && mv <report-path> ~/.kb-gemini/reports/old/`. Do not delete. Prefer non-`old/` when researching.

## Gemini extension smoke tests

When smoke-testing `kb-cli` / the Gemini extension (`query`, chip match, keepalive, cancel, settle timing, etc.):

1. **Reload first** if you rebuilt since the last reload (see above).
2. Prefer the **cheapest unlocked** model from a fresh `uv run kb-cli list-models`.
3. Today that is usually **`Auto`** (fallback **`Everyday help 4 Hydrogen`** if Auto is missing). Never Neon/Carbon for routine smokes; never locked Carbon.
4. Prefer a **single conversation**: short reply first, then **continue** with a longer reply on the same `--conversation-id` (new nonce each turn). That exercises short quiet-bail **and** substantive settle in one thread. Isolated one-word New-chat smokes are OK for connectivity-only. Re-run `list-models` if the label set changes; never hard-code yesterday’s SKU as permanent.
5. Only use a heavier model when the test specifically needs that SKU (e.g. Neon chip-suffix / High regression). Real reviews use Neon; `:high` only when Neon’s `efforts` includes `high`.
6. Do not enqueue when the target has **no free slots** (`browsers[].busy` / `inflight >= max_inflight`). One extension instance supports up to **2** concurrent Gemini tabs. Abort in-flight work with SIGINT or SIGTERM. SIGKILL leaves capacity stuck until timeout.
7. **After a fix + reload: re-smoke only what failed** (and a cheap live-build check if needed). Do not re-run the full suite.

```bash
uv run kb-cli browsers   # one server; prefer free capacity (busy false / inflight < max_inflight)
uv run kb-cli list-models --timeout 180
# Turn 1 — short settle path (New chat OK)
uv run kb-cli query "Reply with exactly one word: pong. nonce:$RANDOM" \
  --model 'Auto' --timeout 180 --final-json > /tmp/kb-smoke-short.json
# Turn 2 — longer settle path in the SAME thread (reuse conversation_id)
CID=$(python -c "import json; print(json.load(open('/tmp/kb-smoke-short.json'))['conversation_id'])")
uv run kb-cli query "In 4-6 sentences explain what a mutex is. nonce:$RANDOM" \
  --model 'Auto' --conversation-id "$CID" --timeout 180 --final-json > /tmp/kb-smoke-long.json
```

**Model skip** (chip already matches): run the same `--model` twice. Assert `model_selected.payload.skipped === true` on the second (or first, if the chip was already that model). Do **not** use composing deltas as a skip proxy — keepalive still emits `composing: true` after select/skip. Skip gate is `pickerIsOpen()`, not `menuRoots().length` (closed `aria-controls` panels stay in the DOM).

**Scroll deltas**: expect `tail_gap` / `scroll_top` / `hard_left_ms` on generation deltas. `scroll_fires` may stay `0` when Gemini auto-follows the tip above the composer while length grows. Flat thinking (no answer length growth) for ~60s triggers a **nudge**: short human scrolls + wander (no OS focus steal mid-gen); deltas may include `nudge: true` / `nudge_reason` / `activity_ms`. **OS / tab focus:** `findOrCreateTab` opens with `active: false` and never `tabs.update({active})` on reuse. Quiet `FOCUS_TAB` activates the tab only (no OS window focus) — required before model-picker open/scrape; `stealOsFocus` on stalls/recovery, including **before the first submit Enter** (submit is stall/recovery, not quiet compose), picker menu never opens, Send click, attach chip retry, send-disabled wait, new-chat blank timeout. Mid-generation never steals. Nudge does **not** reset answer `idle_ms` — hard `--timeout` still wins.

**Fresh vs continue**: Related real Gemini work must **reuse** `--conversation-id` from the prior related query (or recover via `conversations` / search) — do not New-chat when that thread already has context. Settle smokes should also continue (short → longer) in one thread. `query` without `--conversation-id` forces New chat: OK for connectivity-only smokes, unrelated topics, or explicit fresh-thread asks; never for densify/mine tab reuse. `list-models` while continuing should pass the same id; `--final-json` is accepted for script parity (output is already one JSON object).

**Never** `kb-cli … | python <<'PY'` — the heredoc steals stdin from the pipe. Write CLI JSON to a file, then `python` that path (or use `python -c` with an explicit file read).

On this machine `kb serve` runs as the **user systemd** unit `knowledge-base.service` (`127.0.0.1:9099`). Prefer restart/status via systemctl — do **not** start a second `uv run kb serve` (duplicate listeners flap `browsers[]`):

```bash
systemctl --user status knowledge-base.service
systemctl --user restart knowledge-base.service
```

If `kb-cli browsers` cannot connect, check that unit first; only fall back to a one-off `uv run kb serve --host 127.0.0.1 --port 9099` when the unit is absent.

## Waits / pacing (no fixed sleeps)

When the agent sleeps, polls, or inserts a gap between CLI/browser actions, use a **Gaussian** delay (mean ± sigma, clamped), not a flat `sleep N`. Fixed intervals create a detectable cadence.

```bash
# gauss_sleep MEAN SIGMA LO HI — sample ~N(mean, sigma), clamp to [lo, hi], then sleep.
# Paste the function and the call in the same shell. Example call overrides the defaults.
gauss_sleep() {
  local mean=${1:-2} sigma=${2:-0.6} lo=${3:-0.4} hi=${4:-5}
  python - <<PY
import random, time
mu, sig, lo, hi = $mean, $sigma, $lo, $hi
t = max(lo, min(hi, random.gauss(mu, sig)))
time.sleep(t)
print(f"# slept {t:.2f}s", flush=True)
PY
}
gauss_sleep 2 0.7 0.5 4
```

Extension + CLI use the same rule: extension imports `sampleGauss` from `extension/gemini-kb/src/shared/constants.js` (no `KB` globals); background `sleepGauss` is module-local; CLI `_gauss_sleep` — no flat `sleep(N)` / `setTimeout(..., N)` / fixed backoffs for pacing.
