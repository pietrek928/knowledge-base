/**
 * Gemini model / effort picker helpers (DOM-fragile; shared scrape + select).
 */
import * as H from "../human/index.js";
import { Effort, EventType, sampleGauss, Gauss } from "../shared/constants.js";
import { pollUntil } from "../shared/poll.js";
import {
  getRemoteAbortSignal,
  throwIfRemoteAborted,
} from "../content/page_state.js";
import {
  slugify,
  modelCoreTokens,
  tokenTailEq,
  chipMatches,
  effortFromLabel,
  isJunkChromeLabel,
  looksLikeModelLabel,
  isEffortOnlyLabel,
  isModelRowLabel,
  normalizeModelLabel,
  pickModelRow,
  modelsFromItems as modelsFromItemsPure,
  EFFORT_START_RE,
  EFFORT_EXACT_RE,
  DEFAULT_EFFORT,
} from "./chip.js";

const capturePageDebugHtml = () =>
  String(document.documentElement?.outerHTML || document.body?.outerHTML || "");

const isLocked = (el) => {
  if (!el) return true;
  if (el.getAttribute("aria-disabled") === "true") return true;
  if (el.hasAttribute("disabled")) return true;
  const cls = (el.className || "").toString().toLowerCase();
  if (/\blocked\b|disabled|paywall|upgrade|unavailable/.test(cls)) return true;
  const label = (el.getAttribute("aria-label") || el.textContent || "").toLowerCase();
  // "Unlock 4 Carbon" rows / paywall copy — treat as locked even if still clickable.
  if (
    /\bunlock\b|\blocked\b|upgrade|subscribe|not available|unavailable|get\s+(pro|ultra)|premium/i.test(
      label
    )
  ) {
    return true;
  }
  const lockish = el.querySelector?.(
    [
      '[aria-label*="lock" i]',
      '[aria-label*="unlock" i]',
      '[data-test-id*="lock" i]',
      '[data-icon*="lock" i]',
      'svg[aria-label*="lock" i]',
      '[data-mat-icon-name="lock"]',
      '[data-mat-icon-name*="lock" i]',
      '[fonticon="lock"]',
      '[fonticon*="lock" i]',
      "mat-icon.lock",
      ".lock-icon",
      "img[src*='lock' i]",
    ].join(", ")
  );
  if (lockish) return true;
  // pointer-events none / inert
  try {
    const style = window.getComputedStyle(el);
    if (style.pointerEvents === "none" || style.opacity === "0") return true;
  } catch {
    /* ignore */
  }
  return false;
};

/**
 * Walk menu-item-like ancestors only (not whole panels — panel querySelector
 * would see Carbon's lock icon and poison sibling High rows).
 */
const hasLockedAncestor = (el) => {
  let n = el?.parentElement;
  for (let d = 0; n && n !== document.body && d < 16; d++, n = n.parentElement) {
    const role = (n.getAttribute?.("role") || "").toLowerCase();
    const itemish =
      /^(menuitem|menuitemradio|option|button)$/.test(role) ||
      n.matches?.("button, [mat-menu-item], a[href]") ||
      n.hasAttribute?.("mat-menu-item");
    if (!itemish) continue;
    if (isLocked(n)) return true;
  }
  return false;
};

const isEffectivelyLocked = (el) => isLocked(el) || hasLockedAncestor(el);

/** Paywall / "Unlock 4 Carbon" overlay after clicking a locked mode. */
const findUnlockPopup = () => {
  const sels = [
    '[aria-label*="Unlock" i]',
    '[data-test-id*="unlock" i]',
    '[data-test-id*="upsell" i]',
    '[data-test-id*="paywall" i]',
    'button[aria-label*="Unlock" i]',
    '[role="dialog"]',
    ".cdk-overlay-pane",
  ];
  for (const s of sels) {
    for (const el of document.querySelectorAll(s)) {
      const t = (el.getAttribute("aria-label") || el.innerText || "").replace(/\s+/g, " ").trim();
      if (!t) continue;
      if (/\bunlock\b/i.test(t) && /\b(carbon|pro|ultra|flash|argon|helium|mode|model|\d)\b/i.test(t)) {
        return el;
      }
      if (/^Unlock\b/i.test(t) && t.length < 80) return el;
    }
  }
  return null;
};

const dismissUnlockPopup = async () => {
  const pop = findUnlockPopup();
  if (!pop) return false;
  await H.humanKey(document.activeElement || document.body, "Escape");
  await H.sleep(H.sampleGauss(200, 50, 100, 400));
  // Click outside / close if still open
  if (findUnlockPopup()) {
    const close =
      document.querySelector(
        '[aria-label*="close" i], button[aria-label*="Close" i], [data-test-id*="close" i]'
      ) || null;
    if (close) {
      try {
        await H.humanClick(close);
      } catch {
        /* ignore */
      }
    }
  }
  return true;
};

const labelOf = (el) =>
  (el?.getAttribute?.("aria-label") || el?.textContent || "").replace(/\s+/g, " ").trim();


const activeModeFromTrigger = (t) => {
  if (!t) return null;
  const m = String(t).match(/currently\s+(.+)$/i);
  if (m) return m[1].replace(/\s+/g, " ").trim();
  return looksLikeModelLabel(t) ? t : null;
};

const findModelTrigger = () => {
  const sels = [
    '[data-test-id="bard-mode-menu-button"]',
    '[data-test-id*="bard-mode" i]',
    '[data-test-id*="mode-menu" i]',
    '[data-test-id*="model" i]',
    'button[aria-label*="mode picker" i]',
    'button[aria-haspopup="listbox"]',
    'button[aria-haspopup="menu"]',
    'button[aria-haspopup="true"]',
    'button[aria-label*="Flash" i]',
    'button[aria-label*="Pro" i]',
    'button[aria-label*="Hydrogen" i]',
    'button[aria-label*="Neon" i]',
    'button[aria-label*="Auto" i]',
    '[role="button"][aria-label*="Flash" i]',
    '[role="button"][aria-label*="Pro" i]',
    '[role="button"][aria-label*="Hydrogen" i]',
    '[role="button"][aria-label*="Neon" i]',
    '[role="button"][aria-label*="Auto" i]',
  ];
  const scored = [];
  for (const s of sels) {
    for (const n of document.querySelectorAll(s)) {
      const t = labelOf(n);
      const testId = (n.getAttribute("data-test-id") || "").toLowerCase();
      if (!looksLikeModelLabel(t) && !/mode|model/i.test(t) && !/bard-mode|mode-menu/.test(testId)) {
        continue;
      }
      if (isJunkChromeLabel(t)) continue;
      let score = 0;
      if (/bard-mode-menu-button/.test(testId)) score += 10;
      if (/mode picker/i.test(t)) score += 8;
      if (looksLikeModelLabel(t)) score += 5;
      if (/\b(flash|argon|helium|hydrogen|neon|carbon|pro|auto)\b/i.test(t)) score += 3;
      if (n.getAttribute("aria-haspopup")) score += 1;
      // Prefer near bottom (composer toolbar) over top account chrome.
      const rect = n.getBoundingClientRect();
      if (rect.top > window.innerHeight * 0.45) score += 2;
      if (rect.width > 0 && rect.height > 0) scored.push({ n, t, score });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  if (scored[0]) return scored[0].n;

  // Last resort: visible buttons whose text is clearly a model name.
  for (const n of document.querySelectorAll("button, [role='button']")) {
    const t = labelOf(n);
    if (looksLikeModelLabel(t)) return n;
  }
  return null;
};

const readActiveModelLabel = () => {
  const trig = findModelTrigger();
  if (!trig) return null;
  return activeModeFromTrigger(labelOf(trig));
};

const menuRoots = () => {
  const roots = [];
  const trig = document.querySelector(
    '[data-test-id="bard-mode-menu-button"], [aria-label*="mode picker" i]'
  );
  if (trig) {
    const cid = trig.getAttribute("aria-controls");
    if (cid) {
      const el = document.getElementById(cid);
      if (el) roots.push(el);
    }
  }
  for (const el of document.querySelectorAll(
    '[role="menu"], [role="listbox"], mat-menu, .mat-mdc-menu-panel'
  )) {
    const probe = `${el.getAttribute("aria-label") || ""} ${el.textContent || ""}`.slice(0, 400);
    // Skip unrelated chrome menus (upload, account, …).
    if (/upload file|attach|google apps|account|settings/i.test(probe) &&
        !/mode|argon|helium|hydrogen|neon|flash|pro|thinking|\bauto\b/i.test(probe)) {
      continue;
    }
    roots.push(el);
  }
  // Mode panels sometimes live only in a cdk pane without role=menu yet.
  for (const pane of document.querySelectorAll(".cdk-overlay-pane")) {
    const t = pane.innerText || "";
    if (/argon|helium|hydrogen|neon|xenon|thinking level|\bflash\b|\bpro\b|\bauto\b|mode picker/i.test(t)) {
      roots.push(pane);
    }
  }
  return [...new Set(roots)];
};

const menuItems = () => {
  const menus = menuRoots();
  // Do not fall back to document.body — that scrapes page chrome as "models".
  if (!menus.length) return [];
  const items = [];
  const seen = new Set();
  const push = (el, label) => {
    const t = normalizeModelLabel(label);
    if (!t || t.length > 120) return;
    if (isJunkChromeLabel(t)) return;
    if (seen.has(t)) return;
    seen.add(t);
    items.push({ el, label: t, locked: isLocked(el) });
  };
  for (const root of menus) {
    // Prefer explicit menu rows.
    for (const el of root.querySelectorAll(
      '[role="menuitem"], [role="option"], [role="menuitemradio"], [mat-menu-item], button, [role="button"], a'
    )) {
      const label = el.getAttribute("aria-label") || el.textContent || "";
      // Keep mode-ish rows; also keep short plain labels (new Gemini codenames).
      const t = normalizeModelLabel(label);
      if (!t) continue;
      const modeish =
        /gemini|flash|pro|ultra|thinking|effort|fast|medium|high|low|argon|helium|hydrogen|neon|xenon|krypton|radon|carbon|auto|mode|level|everyday|analysis|complex/i.test(
          t
        ) || t.length <= 40;
      if (!modeish) continue;
      push(el, t);
    }
    // Mode pills often split primary/secondary text without a useful aria-label.
    for (const el of root.querySelectorAll(
      "[data-test-id*='mode' i], [data-test-id*='model' i], .logo-pill-label-container, .picker-primary-text"
    )) {
      const row =
        el.closest('[role="menuitem"], [role="option"], button, [role="button"], a, li, [mat-menu-item]') ||
        el;
      const primary = row.querySelector(".picker-primary-text");
      const secondary = row.querySelector(".picker-secondary-text");
      const t = primary
        ? `${primary.textContent || ""} ${secondary?.textContent || ""}`.replace(/\s+/g, " ").trim()
        : (row.getAttribute("aria-label") || row.textContent || "").replace(/\s+/g, " ").trim();
      if (t) push(row, t);
    }
  }
  return items;
};

/** Ms until opts.deadlineAt. Infinity when the caller set no wall clock. */
const msLeft = (opts) => {
  const dl = Number(opts?.deadlineAt);
  if (!Number.isFinite(dl)) return Infinity;
  return dl - Date.now();
};

/** Sleep one gauss sample, capped by the caller's deadline. False if out of time. */
const sleepGauss = async (opts, cfg) => {
  if (opts?.stop?.()) return false;
  const left = msLeft(opts);
  if (left <= 0) return false;
  const sample = typeof cfg === "number" ? cfg : sampleGauss(cfg);
  const nap = Math.min(sample, left);
  if (!(nap > 0)) return false;
  await H.sleep(nap);
  return !(opts?.stop?.() || msLeft(opts) <= 0);
};

const openPicker = async (opts = {}) => {
  if (opts.budgetMs != null && !Number.isFinite(Number(opts.deadlineAt))) {
    opts.deadlineAt = Date.now() + Number(opts.budgetMs);
  }
  if (opts.stop?.() || msLeft(opts) <= 0) return findModelTrigger();
  // Tab must be active or the CDK menu never mounts (quiet-focus tabs open hidden).
  await H.focusTab({ stealOsFocus: false });
  let trig = findModelTrigger();
  if (!trig) {
    // Fresh /app: the mode chip mounts after the shell. Short gauss-backed wait.
    const budget = Math.min(H.sampleGauss(2800, 600, 1600, 4500), msLeft(opts));
    if (!(budget > 0)) throw new Error("model picker trigger not found");
    trig = await pollUntil({
      signal: getRemoteAbortSignal(),
      deadlineMs: budget,
      mean: 280,
      sigma: 70,
      lo: 140,
      hi: 520,
      sample: () => {
        throwIfRemoteAborted();
        return findModelTrigger();
      },
    });
  }
  if (!trig) throw new Error("model picker trigger not found");
  // Require aria-expanded — closed aria-controls panels still have menuItems().
  const isOpen = () => trig.getAttribute("aria-expanded") === "true";
  const budgetLow = () => Number.isFinite(Number(opts.deadlineAt)) && msLeft(opts) < 4000;
  let stoleOnStall = false;
  if (!isOpen()) {
    if (opts.stop?.() || msLeft(opts) <= 0) return trig;
    await H.humanClick(trig);
    await H.betweenActions();
  }
  // Wait while closed. A closed aria-controls panel still has menuItems(),
  // so the loop keys off !isOpen() (reclick/steal only then). Success break
  // still requires items on an actually open panel.
  // With a deadline, stop after 2–3 closed tries once remaining time is low
  // (first focus-steal + click counts as try 1). Unbounded callers keep 6.
  const maxClosedTries = budgetLow() ? 3 : 6;
  for (let i = 0; i < maxClosedTries && !isOpen(); i++) {
    if (opts.stop?.() || msLeft(opts) <= 0) break;
    const nap = Math.min(H.sampleGauss(220, 40, 120, 400), msLeft(opts));
    if (!(nap > 0)) break;
    await H.sleep(nap);
    if (isOpen() && menuItems().length) break;
    if (!isOpen()) {
      if (!stoleOnStall) {
        stoleOnStall = true;
        if (opts.stop?.() || msLeft(opts) <= 0) break;
        await H.focusTab({ stealOsFocus: true });
        trig = findModelTrigger() || trig;
      }
      if (opts.stop?.() || msLeft(opts) <= 0) break;
      await H.humanClick(trig);
      await H.betweenActions();
      const triesDone = i + 1;
      if (
        stoleOnStall &&
        !isOpen() &&
        budgetLow() &&
        triesDone >= 2 &&
        (triesDone >= 3 || msLeft(opts) < 1500)
      ) {
        break;
      }
    }
  }
  return trig;
};

const closePicker = async () => {
  await H.humanKey(document.activeElement || document.body, "Escape");
  await H.sleep(H.sampleGauss(200, 50, 100, 400));
};

const waitForMenuItems = async (tries = 8) => {
  const n = Math.max(1, Number(tries) || 8);
  // ~tries × hi sleep as a wall budget (same bound as the old for-loop).
  const deadlineMs = n * 400;
  const items = await pollUntil({
    signal: getRemoteAbortSignal(),
    deadlineMs,
    mean: 200,
    sigma: 40,
    lo: 120,
    hi: 350,
    sample: () => {
      throwIfRemoteAborted();
      const rows = menuItems().filter((i) => !i.locked && !isJunkChromeLabel(i.label));
      return rows.length ? rows : null;
    },
  });
  return items || [];
};


/** Prefer `.picker-primary-text` when present (e.g. "High" from "High Extra thorough"). */
const effortPrimaryText = (item) => {
  const el = item?.el;
  if (el?.querySelector) {
    const primary = el.querySelector(".picker-primary-text");
    if (primary) {
      const t = (primary.textContent || "").replace(/\s+/g, " ").trim();
      if (t) return t;
    }
  }
  return String(item?.label || "").replace(/\s+/g, " ").trim();
};

/**
 * Strict effort-only row: primary text matches EFFORT_START/EXACT.
 * Do not use bare effortFromLabel(fullLabel) === want (false positives).
 */
const isStrictEffortRow = (item) => {
  if (!item?.el || isEffectivelyLocked(item.el)) return false;
  const full = String(item.label || "").replace(/\s+/g, " ").trim();
  const primary = effortPrimaryText(item);
  if (/^thinking(\s*level)?$/i.test(full) || /^thinking(\s*level)?$/i.test(primary)) {
    return false;
  }
  if (!isEffortOnlyLabel(full) && !isEffortOnlyLabel(primary)) return false;
  return EFFORT_START_RE.test(primary) || EFFORT_EXACT_RE.test(primary);
};

const effortTokenFromPrimary = (item) => {
  const primary = effortPrimaryText(item);
  if (!(EFFORT_START_RE.test(primary) || EFFORT_EXACT_RE.test(primary))) return null;
  const m = primary.toLowerCase().match(EFFORT_START_RE);
  return m ? m[1].toLowerCase() : null;
};

const matchWantEffort = (item, wantEffort) => {
  const want = String(wantEffort || "").toLowerCase();
  if (!want || !isStrictEffortRow(item)) return false;
  return effortTokenFromPrimary(item) === want;
};

const collectStrictEffortRows = (items) =>
  (items || []).filter((i) => isStrictEffortRow(i));

const discoverEffortLevelsSeen = (rawItems) => {
  const labels = [];
  const tokens = [];
  const seenLabel = new Set();
  const seenTok = new Set();
  for (const it of rawItems || []) {
    if (!it?.el || isEffectivelyLocked(it.el)) continue;
    const full = String(it.label || "").replace(/\s+/g, " ").trim();
    if (!full || /^thinking(\s*level)?$/i.test(full)) continue;
    if (!isEffortOnlyLabel(full) && !isStrictEffortRow(it)) continue;
    if (!isStrictEffortRow(it) && !(EFFORT_START_RE.test(full) || EFFORT_EXACT_RE.test(full))) {
      continue;
    }
    if (!seenLabel.has(full)) {
      seenLabel.add(full);
      labels.push(full);
    }
    const tok = effortTokenFromPrimary(it) || effortFromLabel(full);
    if (tok && !seenTok.has(tok)) {
      seenTok.add(tok);
      tokens.push(tok);
    }
  }
  return { labels, tokens };
};

const formatAvailable = (items) => {
  const labels = [
    ...new Set(
      (items || [])
        .map((i) => (typeof i === "string" ? i : i?.label))
        .filter((t) => t && isModelRowLabel(t))
    ),
  ];
  return labels.length ? labels.join(" | ") : "none";
};

const pickerIsOpen = () => {
  const trig = findModelTrigger();
  // Closed aria-controls panels stay in the DOM — do not use menuItems().length.
  return trig?.getAttribute("aria-expanded") === "true";
};

const closePickerIfOpen = async () => {
  if (!pickerIsOpen()) return;
  await closePicker();
};

/** Prefer menuitem/button ancestor over an inner span/div text node. */
const clickableMenuEl = (el) => {
  if (!el?.closest) return el;
  return (
    el.closest(
      '[role="menuitem"], [role="menuitemradio"], [role="option"], [role="button"], button, a, [mat-menu-item]'
    ) || el
  );
};

const isInteractiveControl = (el) => {
  if (!el) return false;
  if (el.getAttribute?.("aria-disabled") === "true" || el.disabled) return false;
  const role = (el.getAttribute?.("role") || "").toLowerCase();
  const tag = (el.tagName || "").toLowerCase();
  if (
    role === "menuitem" ||
    role === "menuitemradio" ||
    role === "option" ||
    role === "button" ||
    role === "radio"
  ) {
    return true;
  }
  if (tag === "button" || tag === "a" || el.hasAttribute?.("mat-menu-item")) return true;
  if (el.tabIndex >= 0) return true;
  return false;
};

const shouldDumpRowHtml = (label) => {
  const t = String(label || "").replace(/\s+/g, " ").trim();
  if (!t) return false;
  if (/^thinking(\s*level)?$/i.test(t)) return true;
  if (isEffortOnlyLabel(t)) return true;
  if (/^(low|medium|high)\b/i.test(t)) return true;
  return isModelRowLabel(t);
};

/** Debug: real clickable-node HTML for Thinking / effort / model rows (cap 12). */
const captureRowHtml = () => {
  const out = [];
  for (const item of menuItems()) {
    if (out.length >= 12) break;
    if (!shouldDumpRowHtml(item.label)) continue;
    const el = item.el;
    if (!el) continue;
    const closest = clickableMenuEl(el);
    const className = String(el.className || "").slice(0, 120);
    out.push({
      label: String(item.label || "").slice(0, 80),
      tagName: el.tagName || null,
      role: el.getAttribute?.("role") || null,
      aria_label: el.getAttribute?.("aria-label") || null,
      className,
      outerHTML: String(el.outerHTML || "").slice(0, 500),
      has_picker_primary_text: !!(el.querySelector && el.querySelector(".picker-primary-text")),
      closest_differs: closest !== el,
      closest_tag: closest?.tagName || null,
      closest_role: closest?.getAttribute?.("role") || null,
      interactive: isInteractiveControl(el),
      closest_interactive: isInteractiveControl(closest),
    });
  }
  return out;
};

const dumpMenuDebug = () => {
  const roots = menuRoots();
  return {
    root_count: roots.length,
    roots: roots.slice(0, 4).map((r) => ({
      tag: r.tagName,
      role: r.getAttribute("role"),
      aria: r.getAttribute("aria-label"),
      text: (r.innerText || "").replace(/\s+/g, " ").trim().slice(0, 800),
    })),
    item_labels: menuItems().map((i) => i.label).slice(0, 40),
    row_html: captureRowHtml(),
  };
};

const buildDebugPayload = (reason) => {
  const html = capturePageDebugHtml();
  return {
    debug_html: html,
    debug_html_length: html.length,
    debug_reason: reason,
    debug_url: location.href,
    debug_title: document.title || "",
    debug_menu: dumpMenuDebug(),
  };
};

const failWithDebug = (message, reason) => {
  const err = new Error(message);
  Object.assign(err, buildDebugPayload(reason || message));
  return err;
};

const debugThrow = (debug, message, reason) => {
  if (debug) throw failWithDebug(message, reason);
  throw new Error(message);
};

const syntheticItemsFromText = () => {
  // When rows aren't proper menuitems, recover labels from visible overlay text.
  const out = [];
  const seen = new Set();
  for (const root of menuRoots()) {
    const lines = (root.innerText || "")
      .split(/\n+/)
      .map((s) => s.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    for (const line of lines) {
      if (line.length > 60 || seen.has(line)) continue;
      if (isJunkChromeLabel(line)) continue;
      if (/^thinking(\s*level)?$/i.test(line)) continue;
      if (
        !looksLikeModelLabel(line) &&
        !isEffortOnlyLabel(line) &&
        !EFFORT_EXACT_RE.test(line) &&
        !EFFORT_START_RE.test(line) &&
        !/^[A-Z][a-z]+(?:\s+(Low|Medium|High|Fast))?$/.test(line)
      ) {
        continue;
      }
      seen.add(line);
      // Click target: try find element with this text in the root.
      let el = null;
      for (const node of root.querySelectorAll("button, [role='button'], [role='menuitem'], [role='option'], li, span, div")) {
        const t = (node.getAttribute("aria-label") || node.textContent || "").replace(/\s+/g, " ").trim();
        if (t === line || t.includes(line)) {
          el = node;
          break;
        }
      }
      if (!el || isEffectivelyLocked(el)) continue;
      out.push({ el, label: line, locked: isEffectivelyLocked(el) });
    }
  }
  return out;
};

const scrapePickerRaw = async (opts = {}) => {
  const debug = !!opts.debug;
  await openPicker();
  let raw = menuItems();
  if (raw.length <= 1) {
    const syn = syntheticItemsFromText();
    if (syn.length) raw = syn;
  }
  raw = raw.map((i) => ({
    ...i,
    locked: i.locked || isEffectivelyLocked(i.el),
  }));
  let items = raw.filter((i) => !i.locked && !isJunkChromeLabel(i.label));
  if (!items.length) {
    items = await waitForMenuItems(debug ? 1 : 12);
  }
  return { raw, items, locked: raw.filter((i) => i.locked) };
};

const modelsFromItems = (items) => {
  return modelsFromItemsPure(
    (items || []).map((it) => ({
      ...it,
      locked: !!(it.locked || (it.el && isEffectivelyLocked(it.el))),
    }))
  );
};

const allMenuItemsMerged = () => {
  let all = menuItems();
  if (all.length <= 1) {
    const syn = syntheticItemsFromText();
    if (syn.length) all = syn;
  }
  return all.map((i) => ({
    ...i,
    locked: i.locked || isEffectivelyLocked(i.el),
  }));
};

const THINKING_MENU_RE = /^thinking(\s*level)?$/i;

const ariaOpensSubmenu = (el) => {
  const v = String(el?.getAttribute?.("aria-haspopup") || "")
    .trim()
    .toLowerCase();
  return !!v && v !== "false";
};

const submenuExpanded = (el) =>
  String(el?.getAttribute?.("aria-expanded") || "").toLowerCase() === "true";

/** Visible name, ignoring descendant effort text glued onto textContent. */
const thinkingRowName = (el) => {
  const aria = String(el?.getAttribute?.("aria-label") || "").replace(/\s+/g, " ").trim();
  const primary = String(el?.querySelector?.(".picker-primary-text")?.textContent || "")
    .replace(/\s+/g, " ")
    .trim();
  const first = String(el?.innerText || el?.textContent || "")
    .split(/\n/)[0]
    .replace(/\s+/g, " ")
    .trim();
  if (THINKING_MENU_RE.test(aria)) return aria;
  if (THINKING_MENU_RE.test(primary)) return primary;
  if (THINKING_MENU_RE.test(first)) return first;
  return "";
};

/** "Thinking" / "Thinking level" menuitem that owns the effort submenu. */
const findThinkingSubmenuTrigger = () => {
  for (const item of allMenuItemsMerged()) {
    const full = String(item.label || "").replace(/\s+/g, " ").trim();
    const named = thinkingRowName(item.el) || effortPrimaryText(item);
    if (!THINKING_MENU_RE.test(full) && !THINKING_MENU_RE.test(named)) continue;
    const el = clickableMenuEl(item.el) || item.el;
    if (ariaOpensSubmenu(el) || ariaOpensSubmenu(item.el)) return { ...item, el };
  }
  for (const root of menuRoots()) {
    for (const el of root.querySelectorAll(
      '[role="menuitem"], [role="menuitemradio"], [role="button"], button'
    )) {
      if (!ariaOpensSubmenu(el)) continue;
      const name = thinkingRowName(el);
      if (name) return { el, label: name, locked: false };
    }
  }
  return null;
};

const openThinkingLevelIfNeeded = async (opts = {}) => {
  const debug = !!opts.debug;
  // Shared across the calls waitEffortRowsStable makes for one settle.
  const thinking = opts.thinking || { clicked: false };
  const pollMax = debug ? 2 : msLeft(opts) < 8000 ? 3 : 10;
  let rows = collectStrictEffortRows(allMenuItemsMerged());
  if (rows.length) return rows;
  if (!pickerIsOpen()) {
    if (opts.stop?.() || msLeft(opts) <= 0) return rows;
    await openPicker(opts);
    await sleepGauss(opts, Gauss.pickerSettle);
    rows = collectStrictEffortRows(allMenuItemsMerged());
    if (rows.length || opts.stop?.() || msLeft(opts) <= 0) return rows;
  }
  // Flat menus paint Low/Medium/High as siblings. Brief wait, then — if
  // they never appear — open the Thinking submenu. High now lives behind
  // that aria-haspopup menuitem; one click per settle, a second click closes it.
  const preMax = debug ? 1 : msLeft(opts) < 8000 ? 2 : 6;
  for (let i = 0; i < preMax && !rows.length; i++) {
    if (opts.stop?.() || msLeft(opts) <= 0) return rows;
    throwIfRemoteAborted();
    rows = collectStrictEffortRows(allMenuItemsMerged());
    if (rows.length) return rows;
    if (!(await sleepGauss(opts, Gauss.menuPoll))) return rows;
  }
  if (!thinking.clicked && !opts.stop?.() && msLeft(opts) > 0) {
    const trigger = findThinkingSubmenuTrigger();
    if (trigger) {
      const triggerEl = clickableMenuEl(trigger.el) || trigger.el;
      // Already expanded: a second click closes the submenu.
      const alreadyOpen = submenuExpanded(triggerEl) || submenuExpanded(trigger.el);
      thinking.clicked = true;
      if (!alreadyOpen) await H.humanClick(triggerEl);
      const confirmMax = debug ? 2 : 5;
      for (let k = 0; k < confirmMax; k++) {
        if (opts.stop?.() || msLeft(opts) <= 0) break;
        throwIfRemoteAborted();
        rows = collectStrictEffortRows(allMenuItemsMerged());
        if (rows.length) return rows;
        if (!(await sleepGauss(opts, Gauss.menuPoll))) break;
      }
    }
  }
  for (let i = 0; i < pollMax && !rows.length; i++) {
    if (opts.stop?.() || msLeft(opts) <= 0) break;
    throwIfRemoteAborted();
    rows = collectStrictEffortRows(allMenuItemsMerged());
    if (rows.length) break;
    if (!(await sleepGauss(opts, Gauss.menuPoll))) break;
  }
  return rows;
};

/** Wait until effort rows are stable (2 consecutive non-empty scrapes) or short settle. */
const waitEffortRowsStable = async (opts = {}) => {
  const debug = !!opts.debug;
  const loopMax = debug ? 3 : msLeft(opts) < 8000 ? 4 : 12;
  const thinking = { clicked: false };
  let prevLen = -1;
  let streak = 0;
  for (let i = 0; i < loopMax; i++) {
    if (opts.stop?.() || msLeft(opts) <= 0) break;
    throwIfRemoteAborted();
    const rows = await openThinkingLevelIfNeeded({ ...opts, thinking });
    if (!rows.length) {
      if (i === 0) {
        // First probe empty: one confirm scrape, then stop. Do not reopen 12×.
        await sleepGauss(opts, Gauss.effortSettle);
        throwIfRemoteAborted();
        return collectStrictEffortRows(allMenuItemsMerged());
      }
      prevLen = -1;
      streak = 0;
    } else if (rows.length === prevLen) {
      streak += 1;
      if (streak >= 1) return rows; // this + previous = 2 consecutive
    } else {
      streak = 0;
      prevLen = rows.length;
    }
    if (!(await sleepGauss(opts, Gauss.effortSettle))) break;
  }
  return collectStrictEffortRows(allMenuItemsMerged());
};

const formatEffortAvailability = (seenLabels, clickableRows) => {
  const seen =
    (seenLabels || []).length > 0 ? seenLabels.join(" | ") : "none";
  const clickable = collectStrictEffortRows(clickableRows || [])
    .map((i) => effortTokenFromPrimary(i) || i.label)
    .filter(Boolean);
  const clickStr = clickable.length ? [...new Set(clickable)].join(" | ") : "none";
  return `seen effort labels: ${seen}; clickable effort rows: ${clickStr}`;
};

/**
 * Per-model proof that High is selectable. Prefer detect-without-click.
 * Only click High if required to expose it, then restore prior effort.
 * Wall clock is ~20–25s. On expiry return { high: false, timed_out: true }
 * and close the picker — never burn the list-models CLI timeout.
 */
const probeModelHighEffort = async (model) => {
  const budgetMs = sampleGauss(22_500, 1_000, 20_000, 25_000);
  const deadlineAt = Date.now() + budgetMs;
  const gate = { stop: false };
  const probeOpts = { deadlineAt, stop: () => gate.stop };
  const result = { high: false, restore_failed: false, seen: [], timed_out: false };
  let timer;
  let snapshot = null;

  const expired = () => gate.stop || msLeft(probeOpts) <= 0;
  const markTimeout = () => {
    result.timed_out = true;
    result.high = false;
    return result;
  };

  const body = async () => {
    try {
      throwIfRemoteAborted();
      if (expired()) return markTimeout();
      await openPicker(probeOpts);
      if (expired()) return markTimeout();
      const all = allMenuItemsMerged();
      const items = all.filter((i) => !i.locked && !isJunkChromeLabel(i.label));
      const modelItem = pickModelRow(
        items.filter((i) => isModelRowLabel(i.label)),
        model.label,
        null
      );
      if (!modelItem || modelItem.locked || isEffectivelyLocked(modelItem.el)) {
        return result;
      }
      await H.humanClick(clickableMenuEl(modelItem.el));
      if (expired()) return markTimeout();
      await H.betweenActions();
      await sleepGauss(probeOpts, Gauss.pickerSettle);
      if (expired()) return markTimeout();
      if (findUnlockPopup()) {
        await dismissUnlockPopup();
        return result;
      }

      const effortRows = await waitEffortRowsStable(probeOpts);
      result.seen = effortRows.map((i) => i.label);
      if (expired()) return markTimeout();
      const highRow = effortRows.find((i) => matchWantEffort(i, Effort.HIGH));
      if (highRow) {
        // Visible unlocked High — advertise without clicking when possible.
        result.high = true;
        return result;
      }

      // Some UIs only expose High after selecting it — click then restore.
      const priorTok =
        effortRows.map((i) => effortTokenFromPrimary(i)).find((t) => t && t !== "high") ||
        DEFAULT_EFFORT;
      const anyHighish = allMenuItemsMerged().find(
        (i) =>
          !i.locked &&
          !isEffectivelyLocked(i.el) &&
          isEffortOnlyLabel(i.label) &&
          matchWantEffort(i, "high")
      );
      if (!anyHighish) return result;

      await H.humanClick(clickableMenuEl(anyHighish.el));
      if (expired()) return markTimeout();
      await H.betweenActions();
      await sleepGauss(probeOpts, Gauss.menuPoll);
      if (expired()) return markTimeout();
      if (findUnlockPopup()) {
        await dismissUnlockPopup();
        return result;
      }

      // Restore prior effort so we don't leave the account on High.
      let restored = false;
      for (let attempt = 0; attempt < 3 && !restored; attempt++) {
        if (expired()) return markTimeout();
        throwIfRemoteAborted();
        if (!pickerIsOpen()) await openPicker(probeOpts);
        if (expired()) return markTimeout();
        const rows = await waitEffortRowsStable(probeOpts);
        const prior = rows.find((i) => matchWantEffort(i, priorTok));
        if (prior) {
          await H.humanClick(clickableMenuEl(prior.el));
          if (expired()) return markTimeout();
          await H.betweenActions();
          restored = true;
          break;
        }
        if (!(await sleepGauss(probeOpts, { mean: 180, sigma: 40, lo: 90, hi: 320 }))) {
          return markTimeout();
        }
      }
      if (expired()) return markTimeout();
      if (!restored) {
        result.restore_failed = true;
        result.high = false;
        return result;
      }
      result.high = true;
      return result;
    } catch (err) {
      if (err?.cancelled || err?.aborted) throw err;
      if (expired()) return markTimeout();
      throw err;
    } finally {
      try {
        await closePickerIfOpen();
      } catch {
        /* close is best-effort */
      }
    }
  };

  try {
    return await Promise.race([
      body().then((value) => {
        if (snapshot) return snapshot;
        snapshot = {
          high: !!value?.high,
          restore_failed: !!value?.restore_failed,
          seen: [...(value?.seen || [])],
          timed_out: !!value?.timed_out,
        };
        return snapshot;
      }),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          gate.stop = true;
          snapshot = {
            high: false,
            restore_failed: !!result.restore_failed,
            seen: [...result.seen],
            timed_out: true,
          };
          resolve(snapshot);
        }, budgetMs);
      }),
    ]);
  } finally {
    gate.stop = true;
    if (timer) clearTimeout(timer);
    try {
      await closePickerIfOpen();
    } catch {
      /* probe must not hang on close */
    }
  }
};

const listUnlockedModels = async (params = {}, emit) => {
  const debugMode = !!params.debug;
  let locked = [];
  let debug = {};
  let models = [];
  let thinking_levels = [];
  let effort_levels_seen = [];
  // Record chip before any probe clicks so we can restore Auto/Hydrogen after Neon.
  const priorModelLabel = readActiveModelLabel();
  const priorEffort = effortFromLabel(priorModelLabel) || DEFAULT_EFFORT;
  const ping = async (payload) => {
    if (typeof emit !== "function") return;
    try {
      await emit(EventType.MODEL_SELECTED, payload || {});
    } catch (_) {
      /* keepalive best-effort */
    }
  };
  // Retry until real model rows appear (effort-only overlay looks non-empty otherwise).
  const scrapeAttempts = debugMode ? 1 : 3;
  for (let attempt = 0; attempt < scrapeAttempts; attempt++) {
    throwIfRemoteAborted();
    if (attempt > 0) await closePickerIfOpen();
    await ping({ phase: "scrape", attempt });
    const scraped = await scrapePickerRaw({ debug: debugMode });
    locked = scraped.locked;
    const discovered = discoverEffortLevelsSeen(scraped.raw);
    effort_levels_seen = discovered.labels;
    thinking_levels = discovered.tokens;
    debug = {
      ...dumpMenuDebug(),
      locked_labels: locked.map((i) => i.label).slice(0, 20),
      effort_levels_seen,
      attempt,
      prior_model: priorModelLabel || null,
      prior_effort: priorEffort,
    };
    // Read-only: keep embedded/default efforts — do NOT stamp thinking_levels onto models.
    models = modelsFromItems(scraped.items);
    if (models.length) break;
    if (debugMode) break;
    await H.sleep(H.sampleGauss(350, 80, 200, 600));
  }
  await closePickerIfOpen();

  if (debugMode && !models.length) {
    throw failWithDebug("no unlocked models scraped", "no unlocked models scraped");
  }

  // High proof: default on; set probe_high=false to scrape-only.
  // Only probe Neon (analysis SKU; was Argon) — not Auto/Hydrogen/Carbon.
  const doProbe = params?.probe_high !== false;
  debug.probe_high = doProbe;
  const probe_restore_failed = [];
  const probe_targets = [];
  if (doProbe) {
    for (const m of models) {
      if (!m?.label) continue;
      if (/\bcarbon\b|\bunlock\b/i.test(m.label)) continue;
      // Analysis SKU only — cuts idle risk vs probing Auto/Hydrogen/Carbon.
      if (!/\bneon\b/i.test(m.label)) continue;
      probe_targets.push(m);
    }
  }
  debug.probe_targets = probe_targets.map((m) => m.id || m.label);
  let probeTimedOut = false;
  for (const m of probe_targets) {
    throwIfRemoteAborted();
    await ping({ phase: "probe", model: m.label });
    await H.sleep(H.sampleGauss(180, 50, 90, 320));
    const probe = await probeModelHighEffort(m);
    await ping({
      phase: "probe_done",
      model: m.label,
      high: !!probe.high,
      timed_out: !!probe.timed_out,
    });
    if (probe.timed_out) probeTimedOut = true;
    if (probe.restore_failed) {
      probe_restore_failed.push(m.id || m.label);
    }
    if (probe.high && !m.efforts.includes("high")) {
      m.efforts = [...m.efforts, "high"];
    }
  }
  if (probe_restore_failed.length) {
    debug.probe_restore_failed = probe_restore_failed;
  }
  if (probeTimedOut) debug.probe_timed_out = true;

  // After Neon probe, restore the model the thread/user was on (not leave Neon selected).
  // A timed-out probe skips restore clicks. A live restore gets its own soft budget
  // so a stuck select cannot eat the list-models CLI timeout.
  if (probeTimedOut) {
    await closePickerIfOpen();
  } else if (probe_targets.length && priorModelLabel) {
    const afterProbe = readActiveModelLabel();
    const stillPrior = chipMatches(afterProbe, priorModelLabel);
    if (!stillPrior) {
      const restoreBudgetMs = sampleGauss(12_000, 1_200, 9_000, 15_000);
      let restoreTimer;
      try {
        throwIfRemoteAborted();
        await ping({ phase: "restore_model", model: priorModelLabel, effort: priorEffort });
        const sel = await Promise.race([
          selectModelAndEffort(priorModelLabel, priorEffort, {
            budgetMs: restoreBudgetMs,
            soft: true,
          }),
          new Promise((resolve) => {
            restoreTimer = setTimeout(() => resolve({ soft_timeout: true }), restoreBudgetMs);
          }),
        ]);
        const restoredLabel = readActiveModelLabel();
        if (!chipMatches(restoredLabel, priorModelLabel)) {
          debug.probe_model_restore_failed = true;
          if (sel?.soft_timeout) debug.probe_model_restore_error = "restore budget";
        }
      } catch (err) {
        if (err?.cancelled) throw err;
        debug.probe_model_restore_failed = true;
        debug.probe_model_restore_error = String(err?.message ?? err);
      } finally {
        if (restoreTimer) clearTimeout(restoreTimer);
        await closePickerIfOpen();
      }
    }
  } else {
    await closePickerIfOpen();
  }

  debug.effort_levels_seen = effort_levels_seen;
  // Also mirror into debug so hot-reinjected gemini_models.js (without content.js)
  // still surfaces tokens before a full extension reload.
  debug.thinking_levels = thinking_levels;

  // Never fall back to effort/Thinking junk — empty is honest.
  return {
    models,
    locked: locked.map((i) => ({ id: slugify(i.label), label: i.label })),
    thinking_levels,
    debug,
  };
};


const selectModelAndEffort = async (model, effort, opts = {}) => {
  const debug = !!opts.debug;
  if (opts.budgetMs != null && !Number.isFinite(Number(opts.deadlineAt))) {
    opts.deadlineAt = Date.now() + Number(opts.budgetMs);
  }
  const want = slugify(model);
  const wantEffort = (effort || DEFAULT_EFFORT).toLowerCase();
  const outOfTime = () =>
    !!(opts.stop?.() || (Number.isFinite(Number(opts.deadlineAt)) && msLeft(opts) <= 0));
  const bailIfOutOfTime = () => {
    if (!outOfTime()) return null;
    if (opts.soft) {
      return {
        model: want,
        effort: wantEffort,
        label: readActiveModelLabel() || "",
        soft_timeout: true,
      };
    }
    throw new Error("model select budget exceeded");
  };
  try {
    throwIfRemoteAborted();
    // Skip picker when chip already matches model + effort.
    // Trailing effort token is authoritative. Chip often omits the effort word for
    // medium — soft-skip only in that case (never soft-skip high/low/fast).
    // Use pickerIsOpen() — not menuRoots().length — closed aria-controls panels still
    // exist in the DOM and would permanently block skip.
    const chipNow = readActiveModelLabel();
    if (chipNow && chipMatches(chipNow, model) && !pickerIsOpen()) {
      const trailing = String(chipNow).match(/\b(low|medium|high|fast)\s*$/i);
      const chipEffort = trailing
        ? trailing[1].toLowerCase()
        : effortFromLabel(chipNow);
      const mediumOmitted = wantEffort === "medium" && !chipEffort;
      if (chipEffort === wantEffort || mediumOmitted) {
        return {
          model: want,
          effort: wantEffort,
          label: chipNow,
          skipped: true,
        };
      }
    }
    const beforeOpen = bailIfOutOfTime();
    if (beforeOpen) return beforeOpen;
    await openPicker(opts);
    let allItems = allMenuItemsMerged();
    let items = allItems.filter((i) => !i.locked && !isJunkChromeLabel(i.label));
    if (!items.length) {
      items = await waitForMenuItems(debug ? 1 : 12);
    }
    const modelRows = items.filter((i) => isModelRowLabel(i.label));
    const lockedMatches = allItems.filter(
      (i) => (i.locked || isEffectivelyLocked(i.el)) && chipMatches(i.label, model)
    );
    const modelItem = pickModelRow(modelRows.length ? modelRows : items, model, wantEffort);
    if (!modelItem) {
      if (lockedMatches.length) {
        debugThrow(
          debug,
          `model locked / requires unlock: ${model}. ` +
            `Available unlocked: ${formatAvailable(items)}. ` +
            `Locked matches: ${formatAvailable(lockedMatches)}`,
          "model_locked"
        );
      }
      debugThrow(
        debug,
        `model not found: ${model}. Available from Gemini: ${formatAvailable(items)}`,
        "model_not_found"
      );
    }
    await H.humanClick(clickableMenuEl(modelItem.el));
    await H.betweenActions();
    await H.sleep(H.sampleGauss(250, 60, 120, 450));
    if (findUnlockPopup()) {
      await dismissUnlockPopup();
      debugThrow(
        debug,
        `model locked / unlock popup after select: ${modelItem.label}. ` +
          `Available unlocked: ${formatAvailable(items.filter((i) => i !== modelItem))}`,
        "model_unlock_popup"
      );
    }

    const embedded = effortFromLabel(modelItem.label);
    if (embedded && embedded === wantEffort) {
      await closePickerIfOpen();
      const label = readActiveModelLabel();
      if (!chipMatches(label, model)) {
        debugThrow(
          debug,
          `model chip mismatch after select: requested=${model} chip=${label || "none"}. ` +
            `Available unlocked: ${formatAvailable(items)}`,
          "model_chip_mismatch"
        );
      }
      return { model: want, effort: wantEffort, label };
    }

    // After model click the overlay may still be settling — wait for stable effort rows
    // before clicking (do not click while overlay is closing). Nested High is opened
    // by openThinkingLevelIfNeeded (one Thinking submenu click per settle).
    const beforeEffort = bailIfOutOfTime();
    if (beforeEffort) return beforeEffort;
    let effortMenu = await waitEffortRowsStable(opts);
    let seenEffortLabels = discoverEffortLevelsSeen(allMenuItemsMerged()).labels;
    if (!seenEffortLabels.length) {
      seenEffortLabels = effortMenu.map((i) => i.label);
    }

    const effortItem = effortMenu.find((i) => matchWantEffort(i, wantEffort));
    if (effortItem) {
      await H.humanClick(clickableMenuEl(effortItem.el));
      await H.betweenActions();
      await H.sleep(sampleGauss(Gauss.pickerSettle));
      if (findUnlockPopup()) {
        await dismissUnlockPopup();
        debugThrow(
          debug,
          `effort locked / unlock popup after select: ${wantEffort}. ` +
            formatEffortAvailability(seenEffortLabels, effortMenu),
          "effort_unlock_popup"
        );
      }
    } else if (
      !effortMenu.length &&
      (wantEffort === DEFAULT_EFFORT || wantEffort === "medium")
    ) {
      // Auto (and some everyday SKUs) have no Thinking-level rows — medium is implicit.
      await closePickerIfOpen();
      const label = readActiveModelLabel();
      if (!chipMatches(label, model)) {
        debugThrow(
          debug,
          `model chip mismatch after select: requested=${model} chip=${label || "none"}. ` +
            `Available unlocked: ${formatAvailable(items)}`,
          "model_chip_mismatch"
        );
      }
      return { model: want, effort: wantEffort, label, effort_implicit: true };
    } else {
      // Honest error: never claim wantEffort without a click or embedded match.
      debugThrow(
        debug,
        `effort not found: ${effort || wantEffort}. ` +
          formatEffortAvailability(seenEffortLabels, effortMenu),
        "effort_not_found"
      );
    }

    await closePickerIfOpen();
    await sleepGauss(opts, { mean: 180, sigma: 40, lo: 90, hi: 320 });
    let label = readActiveModelLabel();
    let stuckEffort = effortFromLabel(label);
    // Reopen/read if chip does not yet show the effort word.
    if (stuckEffort !== wantEffort) {
      try {
        const beforeRecheck = bailIfOutOfTime();
        if (beforeRecheck) return beforeRecheck;
        await openPicker(opts);
        await sleepGauss(opts, Gauss.effortSettle);
        const rows = await waitEffortRowsStable(opts);
        const selected = rows.find(
          (i) =>
            matchWantEffort(i, wantEffort) &&
            (i.el?.getAttribute?.("aria-checked") === "true" ||
              i.el?.getAttribute?.("aria-selected") === "true" ||
              /selected|checked|active/i.test(i.el?.className || ""))
        );
        label = readActiveModelLabel() || label;
        stuckEffort = effortFromLabel(label);
        if (stuckEffort !== wantEffort && !selected) {
          // One more chip read after close.
          await closePickerIfOpen();
          await H.sleep(sampleGauss(Gauss.effortSettle));
          label = readActiveModelLabel() || label;
          stuckEffort = effortFromLabel(label);
        }
      } catch (err) {
        if (err?.cancelled) throw err;
        /* verification best-effort */
      } finally {
        await closePickerIfOpen();
      }
    }
    if (!chipMatches(label, model)) {
      debugThrow(
        debug,
        `model chip mismatch after select: requested=${model} chip=${label || "none"}. ` +
          `Available unlocked: ${formatAvailable(items)}`,
        "model_chip_mismatch"
      );
    }
    if (stuckEffort && stuckEffort !== wantEffort) {
      debugThrow(
        debug,
        `effort click did not stick: requested=${wantEffort} chip_effort=${stuckEffort} ` +
          `chip=${label || "none"}. ` +
          formatEffortAvailability(seenEffortLabels, effortMenu),
        "effort_chip_mismatch"
      );
    }
    return { model: want, effort: wantEffort, label };
  } finally {
    await closePickerIfOpen();
  }
};

export {
  isLocked,
  isEffectivelyLocked,
  findUnlockPopup,
  findModelTrigger,
  readActiveModelLabel,
  failWithDebug,
  buildDebugPayload,
  capturePageDebugHtml,
  listUnlockedModels,
  selectModelAndEffort,
  chipMatches,
  pickModelRow,
  modelCoreTokens,
  isModelRowLabel,
  isEffortOnlyLabel,
  isStrictEffortRow,
  matchWantEffort,
  effortPrimaryText,
  modelsFromItems,
  discoverEffortLevelsSeen,
  clickableMenuEl,
  isInteractiveControl,
  captureRowHtml,
  slugify,
  tokenTailEq,
  effortFromLabel,
};
