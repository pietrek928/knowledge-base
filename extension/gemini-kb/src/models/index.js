/**
 * Gemini model / effort picker helpers (DOM-fragile; shared scrape + select).
 */
import * as H from "../human/index.js";
import {
  Effort,
  EventType,
  ModelSelectPhase,
  sampleGauss,
  Gauss,
} from "../shared/constants.js";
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

/** Unique normalized menu-row scrape bag. */
const emptyMenuItemBag = () => ({ items: [], seen: new Set() });

const pushMenuItem = (bag, el, label, locked) => {
  const t = normalizeModelLabel(label);
  if (!t || t.length > 120) return;
  if (isJunkChromeLabel(t)) return;
  if (bag.seen.has(t)) return;
  bag.seen.add(t);
  bag.items.push({ el, label: t, locked });
};

const menuItems = () => {
  const menus = menuRoots();
  // Do not fall back to document.body — that scrapes page chrome as "models".
  if (!menus.length) return [];
  const bag = emptyMenuItemBag();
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
      pushMenuItem(bag, el, t, isLocked(el));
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
      if (t) pushMenuItem(bag, row, t, isLocked(row));
    }
  }
  return bag.items;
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

/** Require aria-expanded on this trigger — closed aria-controls panels still have menuItems(). */
const pickerTriggerIsOpen = (trig) => trig?.getAttribute("aria-expanded") === "true";

const pickerBudgetLow = (opts) =>
  Number.isFinite(Number(opts.deadlineAt)) && msLeft(opts) < 4000;

const waitForPickerTrigger = async (opts) => {
  let trig = findModelTrigger();
  if (trig) return trig;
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
  if (!trig) throw new Error("model picker trigger not found");
  return trig;
};

const retryClosedPicker = async (opts, trig) => {
  let stoleOnStall = false;
  // Wait while closed. A closed aria-controls panel still has menuItems(),
  // so the loop keys off !pickerTriggerIsOpen (reclick/steal only then). Success break
  // still requires items on an actually open panel.
  // With a deadline, stop after 2–3 closed tries once remaining time is low
  // (first focus-steal + click counts as try 1). Unbounded callers keep 6.
  const maxClosedTries = pickerBudgetLow(opts) ? 3 : 6;
  for (let i = 0; i < maxClosedTries && !pickerTriggerIsOpen(trig); i++) {
    if (opts.stop?.() || msLeft(opts) <= 0) break;
    const nap = Math.min(H.sampleGauss(220, 40, 120, 400), msLeft(opts));
    if (!(nap > 0)) break;
    await H.sleep(nap);
    if (pickerTriggerIsOpen(trig) && menuItems().length) break;
    if (!pickerTriggerIsOpen(trig)) {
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
        !pickerTriggerIsOpen(trig) &&
        pickerBudgetLow(opts) &&
        triesDone >= 2 &&
        (triesDone >= 3 || msLeft(opts) < 1500)
      ) {
        break;
      }
    }
  }
  return trig;
};

const openPicker = async (opts = {}) => {
  if (opts.budgetMs != null && !Number.isFinite(Number(opts.deadlineAt))) {
    opts.deadlineAt = Date.now() + Number(opts.budgetMs);
  }
  if (opts.stop?.() || msLeft(opts) <= 0) return findModelTrigger();
  // Tab must be active or the CDK menu never mounts (quiet-focus tabs open hidden).
  await H.focusTab({ stealOsFocus: false });
  const found = await waitForPickerTrigger(opts);
  if (!pickerTriggerIsOpen(found)) {
    if (opts.stop?.() || msLeft(opts) <= 0) return found;
    await H.humanClick(found);
    await H.betweenActions();
  }
  return retryClosedPicker(opts, found);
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

const thinkingTriggerEl = (trigger) =>
  trigger ? clickableMenuEl(trigger.el) || trigger.el : null;

const thinkingControlledPanel = (triggerOrEl) => {
  const el = triggerOrEl?.el || triggerOrEl;
  if (!el?.getAttribute) return null;
  const cid = el.getAttribute("aria-controls");
  if (!cid) return null;
  return document.getElementById(cid);
};

/** Menu rows from one root (Thinking aria-controls panel or any menu pane). */
const itemsFromMenuRoot = (root) => {
  if (!root?.querySelectorAll) return [];
  const bag = emptyMenuItemBag();
  for (const el of root.querySelectorAll(
    '[role="menuitem"], [role="option"], [role="menuitemradio"], [mat-menu-item], button, [role="button"], a, gem-menu-item'
  )) {
    const primary = el.querySelector?.(".picker-primary-text");
    const secondary = el.querySelector?.(".picker-secondary-text");
    const t = primary
      ? `${primary.textContent || ""} ${secondary?.textContent || ""}`.replace(/\s+/g, " ").trim()
      : (el.getAttribute("aria-label") || el.textContent || "").replace(/\s+/g, " ").trim();
    if (t) pushMenuItem(bag, el, t, isLocked(el) || isEffectivelyLocked(el));
  }
  return bag.items;
};

/** Known effort token, or slug of primary text for unknown UI labels. */
const effortTokenFromRow = (item) => {
  const known =
    effortTokenFromPrimary(item) ||
    effortFromLabel(effortPrimaryText(item)) ||
    effortFromLabel(item?.label);
  if (known) return known;
  const primary = effortPrimaryText(item) || String(item?.label || "");
  const slug = slugify(primary);
  if (!slug || slug === "thinking" || slug.startsWith("thinking-")) return null;
  // Prefer first segment ("extra-thorough" → keep full slug if short).
  return slug.length <= 32 ? slug : slug.split("-").slice(0, 3).join("-");
};

/** Candidate effort choice inside the Thinking panel (not models / trigger). */
const isPanelEffortCandidate = (item) => {
  if (!item?.el || isEffectivelyLocked(item.el)) return false;
  const full = String(item.label || "").replace(/\s+/g, " ").trim();
  const primary = effortPrimaryText(item);
  if (!full && !primary) return false;
  if (THINKING_MENU_RE.test(full) || THINKING_MENU_RE.test(primary)) return false;
  if (isModelRowLabel(full) || looksLikeModelLabel(full)) return false;
  if (isJunkChromeLabel(full)) return false;
  if (isStrictEffortRow(item)) return true;
  if (isEffortOnlyLabel(full) || isEffortOnlyLabel(primary)) return true;
  // Short non-model row mounted in the effort submenu.
  return full.length > 0 && full.length <= 48;
};

const emptyEffortDiscoveryBag = () => ({
  rows: [],
  labels: [],
  tokens: [],
  seenLabel: new Set(),
  seenTok: new Set(),
  seenEl: new Set(),
});

const pushEffortDiscovery = (bag, item, loose) => {
  if (!item?.el || bag.seenEl.has(item.el)) return;
  const ok = loose ? isPanelEffortCandidate(item) : isStrictEffortRow(item);
  if (!ok) return;
  const tok = effortTokenFromRow(item);
  if (!tok) return;
  bag.seenEl.add(item.el);
  bag.rows.push(item);
  const lab = effortPrimaryText(item) || item.label;
  if (lab && !bag.seenLabel.has(lab)) {
    bag.seenLabel.add(lab);
    bag.labels.push(lab);
  }
  if (!bag.seenTok.has(tok)) {
    bag.seenTok.add(tok);
    bag.tokens.push(tok);
  }
};

/**
 * Discover every available effort row after Thinking may be open.
 * Panel rows (loose) + global strict rows. Does not invent High.
 */
const collectEffortDiscovery = () => {
  const bag = emptyEffortDiscoveryBag();

  const trigger = findThinkingSubmenuTrigger();
  const triggerEl = thinkingTriggerEl(trigger);
  const panel = thinkingControlledPanel(triggerEl) || thinkingControlledPanel(trigger?.el);
  if (panel) {
    for (const it of itemsFromMenuRoot(panel)) pushEffortDiscovery(bag, it, true);
  }
  for (const it of allMenuItemsMerged()) pushEffortDiscovery(bag, it, false);

  return {
    rows: bag.rows,
    labels: bag.labels,
    tokens: bag.tokens,
    trigger,
    triggerEl,
    panel,
    expanded: !!(triggerEl && submenuExpanded(triggerEl)),
  };
};

const markThinkingOpened = (thinking, triggerEl) => {
  if (triggerEl && submenuExpanded(triggerEl)) thinking.openedOnce = true;
};

const thinkingStopped = (opts) => !!(opts.stop?.() || msLeft(opts) <= 0);

/** Only success is non-empty rows — aria-expanded alone is not a scrape. */
const pollForEffortRows = async (ctx, triggerEl, confirmMax) => {
  for (let k = 0; k < confirmMax; k++) {
    if (thinkingStopped(ctx.opts)) break;
    throwIfRemoteAborted();
    const el = thinkingTriggerEl(findThinkingSubmenuTrigger()) || triggerEl;
    markThinkingOpened(ctx.thinking, el);
    const disc = collectEffortDiscovery();
    if (disc.rows.length) return disc.rows;
    if (!(await sleepGauss(ctx.opts, Gauss.menuPoll))) break;
  }
  return collectEffortDiscovery().rows;
};

const hoverThinkingTrigger = async (ctx, triggerEl) => {
  ctx.thinking.hovered = true;
  try {
    await H.humanMoveTo(triggerEl);
  } catch {
    /* fall through to click-if-still-collapsed */
  }
  await sleepGauss(ctx.opts, Gauss.effortSettle);
  markThinkingOpened(ctx.thinking, triggerEl);
  const disc = collectEffortDiscovery();
  if (disc.rows.length) return disc.rows;
  if (submenuExpanded(triggerEl)) {
    ctx.thinking.openedOnce = true;
    return pollForEffortRows(ctx, triggerEl, ctx.debug ? 4 : 10);
  }
  return null;
};

const clickThinkingTrigger = async (ctx, triggerEl) => {
  ctx.thinking.clicked = true;
  try {
    await H.humanClick(triggerEl, { forceCdp: true });
  } catch {
    await H.humanClick(triggerEl);
  }
  await sleepGauss(ctx.opts, Gauss.effortSettle);
  markThinkingOpened(ctx.thinking, triggerEl);
  const disc = collectEffortDiscovery();
  if (disc.rows.length) return disc.rows;
  if (submenuExpanded(triggerEl)) {
    ctx.thinking.openedOnce = true;
    return pollForEffortRows(ctx, triggerEl, ctx.debug ? 4 : 10);
  }
  try {
    await H.humanKey(triggerEl, "ArrowRight");
  } catch {
    /* ignore */
  }
  await sleepGauss(ctx.opts, Gauss.menuPoll);
  markThinkingOpened(ctx.thinking, triggerEl);
  if (submenuExpanded(triggerEl)) ctx.thinking.openedOnce = true;
  return null;
};

const tryOpenThinking = async (ctx) => {
  const trigger = findThinkingSubmenuTrigger();
  const triggerEl = thinkingTriggerEl(trigger);
  if (!triggerEl) return collectEffortDiscovery().rows;
  markThinkingOpened(ctx.thinking, triggerEl);

  // Already expanded / previously opened: poll only — never press (toggle closes).
  if (submenuExpanded(triggerEl) || ctx.thinking.openedOnce) {
    return pollForEffortRows(ctx, triggerEl, ctx.debug ? 4 : 10);
  }

  // P0: trusted MOVE opens hover menus; do not click while expanded.
  if (!ctx.thinking.hovered) {
    const hovered = await hoverThinkingTrigger(ctx, triggerEl);
    if (hovered) return hovered;
  }

  // Click only if still collapsed after hover settle.
  if (
    !ctx.thinking.clicked &&
    !submenuExpanded(triggerEl) &&
    !ctx.thinking.openedOnce
  ) {
    const clicked = await clickThinkingTrigger(ctx, triggerEl);
    if (clicked) return clicked;
  }

  return pollForEffortRows(ctx, triggerEl, ctx.debug ? 3 : 8);
};

const reopenPickerForThinking = async (opts, disc) => {
  if (thinkingStopped(opts)) return disc;
  await openPicker(opts);
  await sleepGauss(opts, Gauss.pickerSettle);
  return collectEffortDiscovery();
};

const waitFlatEffortRowsBeforeThinking = async (opts, debug, disc) => {
  // Flat menus paint Low/Medium/High as siblings — brief wait before Thinking.
  const preMax = debug ? 1 : msLeft(opts) < 8000 ? 2 : 6;
  for (let i = 0; i < preMax && !disc.rows.length; i++) {
    if (thinkingStopped(opts)) return { disc, done: disc.rows };
    throwIfRemoteAborted();
    disc = collectEffortDiscovery();
    if (disc.rows.length) return { disc, done: disc.rows };
    if (!(await sleepGauss(opts, Gauss.menuPoll))) return { disc, done: disc.rows };
  }
  return { disc, done: null };
};

const retryThinkingOpenAfterWander = async (ctx) => {
  ctx.thinking.retried = true;
  try {
    await H.wanderPointer();
  } catch {
    /* ignore */
  }
  await sleepGauss(ctx.opts, Gauss.menuPoll);
  const trig = thinkingTriggerEl(findThinkingSubmenuTrigger());
  if (
    trig &&
    !ctx.thinking.openedOnce &&
    !submenuExpanded(trig) &&
    !ctx.thinking.stoleFocus
  ) {
    ctx.thinking.stoleFocus = true;
    try {
      await H.focusTab({ stealOsFocus: true });
    } catch {
      /* ignore */
    }
  }
  if (!trig) return [];
  ctx.thinking.hovered = false;
  try {
    await H.humanMoveTo(trig);
  } catch {
    /* ignore */
  }
  await sleepGauss(ctx.opts, Gauss.effortSettle);
  markThinkingOpened(ctx.thinking, trig);
  if (submenuExpanded(trig)) ctx.thinking.openedOnce = true;
  return pollForEffortRows(ctx, trig, ctx.debug ? 4 : 10);
};

const pollEffortRowsUntilMax = async (opts, pollMax) => {
  let disc = collectEffortDiscovery();
  for (let i = 0; i < pollMax; i++) {
    if (thinkingStopped(opts)) break;
    throwIfRemoteAborted();
    disc = collectEffortDiscovery();
    if (disc.rows.length) break;
    if (!(await sleepGauss(opts, Gauss.menuPoll))) break;
  }
  return collectEffortDiscovery().rows;
};

const openThinkingLevelIfNeeded = async (opts = {}) => {
  const debug = !!opts.debug;
  // Shared across waitEffortRowsStable — never toggle-close an opened submenu.
  const thinking = opts.thinking || {
    clicked: false,
    hovered: false,
    openedOnce: false,
    retried: false,
    stoleFocus: false,
  };
  const pollMax = debug ? 2 : msLeft(opts) < 8000 ? 3 : 10;
  const ctx = { opts, thinking, debug };

  let disc = collectEffortDiscovery();
  if (disc.rows.length) return disc.rows;

  if (!pickerIsOpen()) {
    disc = await reopenPickerForThinking(opts, disc);
    if (disc.rows.length || thinkingStopped(opts)) return disc.rows;
  }

  const flat = await waitFlatEffortRowsBeforeThinking(opts, debug, disc);
  if (flat.done) return flat.done;
  disc = flat.disc;

  if (!thinkingStopped(opts)) {
    let rows = await tryOpenThinking(ctx);
    if (rows.length) return rows;

    // Empty after hover/click: move off and back once — do not click again.
    if (!thinking.retried && !thinkingStopped(opts)) {
      rows = await retryThinkingOpenAfterWander(ctx);
      if (rows.length) return rows;
    }
  }

  return pollEffortRowsUntilMax(opts, pollMax);
};

/** Wait until effort rows are stable (2 consecutive non-empty scrapes) or short settle. */
const waitEffortRowsStable = async (opts = {}) => {
  const debug = !!opts.debug;
  const loopMax = debug ? 3 : msLeft(opts) < 8000 ? 5 : 14;
  const thinking = {
    clicked: false,
    hovered: false,
    openedOnce: false,
    retried: false,
    stoleFocus: false,
  };
  let prevKey = "";
  let streak = 0;
  let emptyPolls = 0;
  for (let i = 0; i < loopMax; i++) {
    if (opts.stop?.() || msLeft(opts) <= 0) break;
    throwIfRemoteAborted();
    const rows = await openThinkingLevelIfNeeded({ ...opts, thinking });
    const disc = collectEffortDiscovery();
    // P1: only non-empty discovery counts — ignore aria-expanded-only.
    const useRows = disc.rows.length ? disc.rows : rows;
    const key = disc.tokens.join(",") || useRows.map((r) => r.label).join("|");
    const trig = thinkingTriggerEl(disc.trigger || findThinkingSubmenuTrigger());
    if (trig && submenuExpanded(trig)) thinking.openedOnce = true;

    if (!useRows.length) {
      emptyPolls += 1;
      // Keep polling the confirm window while expanded/empty; give up after budget loops.
      if (emptyPolls >= (debug ? 3 : 8)) return [];
      prevKey = "";
      streak = 0;
    } else {
      emptyPolls = 0;
      if (key && key === prevKey) {
        streak += 1;
        if (streak >= 1) return useRows;
      } else {
        streak = 0;
        prevKey = key;
      }
    }
    if (!(await sleepGauss(opts, Gauss.effortSettle))) break;
  }
  return collectEffortDiscovery().rows;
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

const probeExpired = (ctx) => ctx.gate.stop || msLeft(ctx.probeOpts) <= 0;

const applyProbeDiscovery = (ctx, disc) => {
  ctx.result.labels = [...(disc.labels || [])];
  ctx.result.seen = [...(disc.labels || [])];
  ctx.result.efforts = [...(disc.tokens || [])];
  ctx.result.high =
    ctx.result.efforts.includes(Effort.HIGH) || ctx.result.efforts.includes("high");
};

const markProbeTimeout = (ctx) => {
  ctx.result.timed_out = true;
  // Keep any efforts already scraped before the wall clock.
  ctx.result.high = ctx.result.efforts.includes("high");
  return ctx.result;
};

const snapProbe = (value) => ({
  high: !!value?.high,
  efforts: [...(value?.efforts || [])],
  labels: [...(value?.labels || value?.seen || [])],
  restore_failed: !!value?.restore_failed,
  seen: [...(value?.seen || value?.labels || [])],
  timed_out: !!value?.timed_out,
  thinking_expanded: !!value?.thinking_expanded,
  panel_chars: Number(value?.panel_chars) || 0,
});

const findProbeModelItem = (model) => {
  const all = allMenuItemsMerged();
  const items = all.filter((i) => !i.locked && !isJunkChromeLabel(i.label));
  return pickModelRow(
    items.filter((i) => isModelRowLabel(i.label)),
    model.label,
    null
  );
};

const probeClickModel = async (ctx, model) => {
  throwIfRemoteAborted();
  if (probeExpired(ctx)) return markProbeTimeout(ctx);
  await openPicker(ctx.probeOpts);
  if (probeExpired(ctx)) return markProbeTimeout(ctx);
  const modelItem = findProbeModelItem(model);
  if (!modelItem || modelItem.locked || isEffectivelyLocked(modelItem.el)) {
    return ctx.result;
  }
  await H.humanClick(clickableMenuEl(modelItem.el));
  if (probeExpired(ctx)) return markProbeTimeout(ctx);
  await H.betweenActions();
  await sleepGauss(ctx.probeOpts, Gauss.pickerSettle);
  if (probeExpired(ctx)) return markProbeTimeout(ctx);
  if (findUnlockPopup()) {
    await dismissUnlockPopup();
    return ctx.result;
  }
  // Selecting a model sometimes closes the picker — reopen so Thinking is reachable.
  if (!pickerIsOpen()) {
    await openPicker(ctx.probeOpts);
    if (probeExpired(ctx)) return markProbeTimeout(ctx);
    await sleepGauss(ctx.probeOpts, Gauss.pickerSettle);
  }
  return null;
};

const stampProbeEffortFallback = (ctx, effortRows) => {
  if (ctx.result.labels.length || !effortRows.length) return;
  ctx.result.labels = effortRows.map((i) => effortPrimaryText(i) || i.label);
  ctx.result.seen = [...ctx.result.labels];
  ctx.result.efforts = [
    ...new Set(effortRows.map((i) => effortTokenFromRow(i)).filter(Boolean)),
  ];
  ctx.result.high = ctx.result.efforts.includes("high");
};

const probeDiscoverEfforts = async (ctx) => {
  const effortRows = await waitEffortRowsStable(ctx.probeOpts);
  const disc = collectEffortDiscovery();
  applyProbeDiscovery(ctx, disc);
  ctx.result.thinking_expanded = !!disc.expanded;
  ctx.result.panel_chars = String(disc.panel?.innerText || "").length;
  stampProbeEffortFallback(ctx, effortRows);
  if (probeExpired(ctx)) return { done: markProbeTimeout(ctx) };
  if (ctx.result.efforts.length) {
    // Panel opened — stamp whatever is available; do not invent High.
    return { done: ctx.result };
  }
  return { done: null, effortRows };
};

const findAnyHighish = () =>
  collectEffortDiscovery().rows.find((i) => matchWantEffort(i, "high")) ||
  allMenuItemsMerged().find(
    (i) =>
      !i.locked &&
      !isEffectivelyLocked(i.el) &&
      isEffortOnlyLabel(i.label) &&
      matchWantEffort(i, "high")
  );

const restoreProbePriorEffort = async (ctx, priorTok) => {
  let restored = false;
  for (let attempt = 0; attempt < 3 && !restored; attempt++) {
    if (probeExpired(ctx)) return markProbeTimeout(ctx);
    throwIfRemoteAborted();
    if (!pickerIsOpen()) await openPicker(ctx.probeOpts);
    if (probeExpired(ctx)) return markProbeTimeout(ctx);
    const rows = await waitEffortRowsStable(ctx.probeOpts);
    applyProbeDiscovery(ctx, collectEffortDiscovery());
    const prior = rows.find((i) => matchWantEffort(i, priorTok));
    if (prior) {
      await H.humanClick(clickableMenuEl(prior.el));
      if (probeExpired(ctx)) return markProbeTimeout(ctx);
      await H.betweenActions();
      restored = true;
      break;
    }
    if (!(await sleepGauss(ctx.probeOpts, { mean: 180, sigma: 40, lo: 90, hi: 320 }))) {
      return markProbeTimeout(ctx);
    }
  }
  if (probeExpired(ctx)) return markProbeTimeout(ctx);
  if (!restored) {
    ctx.result.restore_failed = true;
    ctx.result.high = false;
    return ctx.result;
  }
  applyProbeDiscovery(ctx, collectEffortDiscovery());
  if (!ctx.result.efforts.includes("high")) {
    ctx.result.efforts = [...ctx.result.efforts, "high"];
  }
  ctx.result.high = true;
  return ctx.result;
};

const probeClickHighThenRestore = async (ctx, effortRows) => {
  // Empty discovery: some UIs only expose High after selecting it — click then restore.
  const priorTok =
    effortRows.map((i) => effortTokenFromRow(i)).find((t) => t && t !== "high") ||
    DEFAULT_EFFORT;
  const anyHighish = findAnyHighish();
  if (!anyHighish) return ctx.result;

  await H.humanClick(clickableMenuEl(anyHighish.el));
  if (probeExpired(ctx)) return markProbeTimeout(ctx);
  await H.betweenActions();
  await sleepGauss(ctx.probeOpts, Gauss.menuPoll);
  if (probeExpired(ctx)) return markProbeTimeout(ctx);
  if (findUnlockPopup()) {
    await dismissUnlockPopup();
    applyProbeDiscovery(ctx, collectEffortDiscovery());
    return ctx.result;
  }

  return restoreProbePriorEffort(ctx, priorTok);
};

const runProbeBody = async (ctx, model) => {
  try {
    const early = await probeClickModel(ctx, model);
    if (early) return early;
    const scraped = await probeDiscoverEfforts(ctx);
    if (scraped.done) return scraped.done;
    return probeClickHighThenRestore(ctx, scraped.effortRows);
  } catch (err) {
    if (err?.cancelled || err?.aborted) throw err;
    if (probeExpired(ctx)) return markProbeTimeout(ctx);
    throw err;
  } finally {
    try {
      await closePickerIfOpen();
    } catch {
      /* close is best-effort */
    }
  }
};

/**
 * Per-model effort discovery: select model, open Thinking, scrape every
 * available effort row. Prefer detect-without-click for High; only click High
 * if needed to expose it, then restore prior effort.
 * Wall clock is ~20–25s. On expiry return timed_out — never burn list-models CLI timeout.
 */
const probeModelHighEffort = async (model) => {
  const budgetMs = sampleGauss(22_500, 1_000, 20_000, 25_000);
  const deadlineAt = Date.now() + budgetMs;
  const gate = { stop: false };
  const ctx = {
    gate,
    probeOpts: { deadlineAt, stop: () => gate.stop },
    result: {
      high: false,
      efforts: [],
      labels: [],
      restore_failed: false,
      seen: [],
      timed_out: false,
    },
  };
  let timer;
  let snapshot = null;

  try {
    return await Promise.race([
      runProbeBody(ctx, model).then((value) => {
        if (snapshot) return snapshot;
        snapshot = snapProbe(value);
        return snapshot;
      }),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          gate.stop = true;
          snapshot = snapProbe({ ...ctx.result, timed_out: true });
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

const pingListModels = async (emit, payload) => {
  if (typeof emit !== "function") return;
  try {
    await emit(EventType.MODEL_SELECTED, payload || {});
  } catch (_) {
    /* keepalive best-effort */
  }
};

const scrapeUnlockedModelsLoop = async (debugMode, emit, priorModelLabel, priorEffort) => {
  let locked = [];
  let debug = {};
  let models = [];
  let thinking_levels = [];
  let effort_levels_seen = [];
  // Retry until real model rows appear (effort-only overlay looks non-empty otherwise).
  const scrapeAttempts = debugMode ? 1 : 3;
  for (let attempt = 0; attempt < scrapeAttempts; attempt++) {
    throwIfRemoteAborted();
    if (attempt > 0) await closePickerIfOpen();
    await pingListModels(emit, { phase: ModelSelectPhase.SCRAPE, attempt });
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
  return { locked, debug, models, thinking_levels, effort_levels_seen };
};

const collectNeonProbeTargets = (models, doProbe) => {
  const probe_targets = [];
  if (!doProbe) return probe_targets;
  for (const m of models) {
    if (!m?.label) continue;
    if (/\bcarbon\b|\bunlock\b/i.test(m.label)) continue;
    // Analysis SKU only — cuts idle risk vs probing Auto/Hydrogen/Carbon.
    if (!/\bneon\b/i.test(m.label)) continue;
    probe_targets.push(m);
  }
  return probe_targets;
};

const stampProbeOntoModel = (m, probe, effort_levels_seen, thinking_levels, probe_restore_failed) => {
  if (probe.restore_failed) {
    probe_restore_failed.push(m.id || m.label);
  }
  // Stamp every discovered effort token (not High-only).
  const discovered = [...(probe.efforts || [])];
  if (probe.high && !discovered.includes("high")) discovered.push("high");
  if (discovered.length) {
    m.efforts = [...new Set([...(m.efforts || []), ...discovered])];
  }
  const seenLabels = probe.labels || probe.seen || [];
  if (seenLabels.length) {
    effort_levels_seen = [...new Set([...effort_levels_seen, ...seenLabels])];
  }
  if (discovered.length) {
    thinking_levels = [...new Set([...thinking_levels, ...discovered])];
  }
  return { effort_levels_seen, thinking_levels };
};

const runHighProbes = async (probe_targets, emit, debug, effort_levels_seen, thinking_levels) => {
  const probe_restore_failed = [];
  let probeTimedOut = false;
  for (const m of probe_targets) {
    throwIfRemoteAborted();
    await pingListModels(emit, { phase: ModelSelectPhase.PROBE, model: m.label });
    await H.sleep(H.sampleGauss(180, 50, 90, 320));
    const probe = await probeModelHighEffort(m);
    await pingListModels(emit, {
      phase: ModelSelectPhase.PROBE_DONE,
      model: m.label,
      high: !!probe.high,
      efforts: probe.efforts || [],
      timed_out: !!probe.timed_out,
      thinking_expanded: !!probe.thinking_expanded,
      panel_chars: probe.panel_chars || 0,
    });
    if (probe.timed_out) probeTimedOut = true;
    debug.probe_thinking_expanded = !!probe.thinking_expanded;
    debug.probe_panel_chars = probe.panel_chars || 0;
    const stamped = stampProbeOntoModel(
      m,
      probe,
      effort_levels_seen,
      thinking_levels,
      probe_restore_failed
    );
    effort_levels_seen = stamped.effort_levels_seen;
    thinking_levels = stamped.thinking_levels;
  }
  if (probe_restore_failed.length) {
    debug.probe_restore_failed = probe_restore_failed;
  }
  if (probeTimedOut) debug.probe_timed_out = true;
  return { probeTimedOut, effort_levels_seen, thinking_levels };
};

const restorePriorAfterProbe = async (
  probe_targets,
  priorModelLabel,
  priorEffort,
  probeTimedOut,
  emit,
  debug
) => {
  // After Neon probe, restore the model the thread/user was on (not leave Neon selected).
  // A timed-out probe skips restore clicks. A live restore gets its own soft budget
  // so a stuck select cannot eat the list-models CLI timeout.
  if (probeTimedOut) {
    await closePickerIfOpen();
    return;
  }
  if (!(probe_targets.length && priorModelLabel)) {
    await closePickerIfOpen();
    return;
  }
  const afterProbe = readActiveModelLabel();
  const stillPrior = chipMatches(afterProbe, priorModelLabel);
  if (stillPrior) return;
  const restoreBudgetMs = sampleGauss(12_000, 1_200, 9_000, 15_000);
  let restoreTimer;
  try {
    throwIfRemoteAborted();
    await pingListModels(emit, {
      phase: ModelSelectPhase.RESTORE_MODEL,
      model: priorModelLabel,
      effort: priorEffort,
    });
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
};

const listUnlockedModels = async (params = {}, emit) => {
  const debugMode = !!params.debug;
  // Record chip before any probe clicks so we can restore Auto/Hydrogen after Neon.
  const priorModelLabel = readActiveModelLabel();
  const priorEffort = effortFromLabel(priorModelLabel) || DEFAULT_EFFORT;
  const scraped = await scrapeUnlockedModelsLoop(
    debugMode,
    emit,
    priorModelLabel,
    priorEffort
  );
  let { locked, debug, models, thinking_levels, effort_levels_seen } = scraped;

  if (debugMode && !models.length) {
    throw failWithDebug("no unlocked models scraped", "no unlocked models scraped");
  }

  // High proof: default on; set probe_high=false to scrape-only.
  // Only probe Neon (analysis SKU; was Argon) — not Auto/Hydrogen/Carbon.
  const doProbe = params?.probe_high !== false;
  debug.probe_high = doProbe;
  const probe_targets = collectNeonProbeTargets(models, doProbe);
  debug.probe_targets = probe_targets.map((m) => m.id || m.label);
  const probed = await runHighProbes(
    probe_targets,
    emit,
    debug,
    effort_levels_seen,
    thinking_levels
  );
  effort_levels_seen = probed.effort_levels_seen;
  thinking_levels = probed.thinking_levels;
  await restorePriorAfterProbe(
    probe_targets,
    priorModelLabel,
    priorEffort,
    probed.probeTimedOut,
    emit,
    debug
  );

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

const selectWantEffort = (effort) => (effort || DEFAULT_EFFORT).toLowerCase();

const selectOutOfTime = (opts) =>
  !!(opts.stop?.() || (Number.isFinite(Number(opts.deadlineAt)) && msLeft(opts) <= 0));

const selectBailIfOutOfTime = (opts, want, wantEffort) => {
  if (!selectOutOfTime(opts)) return null;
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

const trySkipSelectModelAndEffort = (model, want, wantEffort) => {
  // Skip picker when chip already matches model + effort.
  // Trailing effort token is authoritative. Chip often omits the effort word for
  // medium — soft-skip only in that case (never soft-skip high/low/fast).
  // Use pickerIsOpen() — not menuRoots().length — closed aria-controls panels still
  // exist in the DOM and would permanently block skip.
  const chipNow = readActiveModelLabel();
  if (!(chipNow && chipMatches(chipNow, model) && !pickerIsOpen())) return null;
  const trailing = String(chipNow).match(/\b(low|medium|high|fast)\s*$/i);
  const chipEffort = trailing ? trailing[1].toLowerCase() : effortFromLabel(chipNow);
  const mediumOmitted = wantEffort === "medium" && !chipEffort;
  if (!(chipEffort === wantEffort || mediumOmitted)) return null;
  return {
    model: want,
    effort: wantEffort,
    label: chipNow,
    skipped: true,
  };
};

const scrapeUnlockedPickerItems = async (debug) => {
  const allItems = allMenuItemsMerged();
  let items = allItems.filter((i) => !i.locked && !isJunkChromeLabel(i.label));
  if (!items.length) {
    items = await waitForMenuItems(debug ? 1 : 12);
  }
  return { allItems, items };
};

const resolveSelectModelItem = (allItems, items, model, wantEffort, debug) => {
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
  return modelItem;
};

const clickSelectModelItem = async (modelItem, items, debug) => {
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
};

const finishEmbeddedEffortSelect = async (ctx, modelItem) => {
  const embedded = effortFromLabel(modelItem.label);
  if (!(embedded && embedded === ctx.wantEffort)) return null;
  await closePickerIfOpen();
  const label = readActiveModelLabel();
  if (!chipMatches(label, ctx.model)) {
    debugThrow(
      ctx.debug,
      `model chip mismatch after select: requested=${ctx.model} chip=${label || "none"}. ` +
        `Available unlocked: ${formatAvailable(ctx.items)}`,
      "model_chip_mismatch"
    );
  }
  return { model: ctx.want, effort: ctx.wantEffort, label };
};

const pickSelectModel = async (ctx) => {
  const beforeOpen = selectBailIfOutOfTime(ctx.opts, ctx.want, ctx.wantEffort);
  if (beforeOpen) return { done: beforeOpen };
  await openPicker(ctx.opts);
  const { allItems, items } = await scrapeUnlockedPickerItems(ctx.debug);
  ctx.items = items;
  const modelItem = resolveSelectModelItem(
    allItems,
    items,
    ctx.model,
    ctx.wantEffort,
    ctx.debug
  );
  await clickSelectModelItem(modelItem, items, ctx.debug);
  const embeddedDone = await finishEmbeddedEffortSelect(ctx, modelItem);
  if (embeddedDone) return { done: embeddedDone };
  return { done: null, modelItem };
};

const clickSelectEffort = async (ctx, effortItem) => {
  await H.humanClick(clickableMenuEl(effortItem.el));
  await H.betweenActions();
  await H.sleep(sampleGauss(Gauss.pickerSettle));
  if (findUnlockPopup()) {
    await dismissUnlockPopup();
    debugThrow(
      ctx.debug,
      `effort locked / unlock popup after select: ${ctx.wantEffort}. ` +
        formatEffortAvailability(ctx.seenEffortLabels, ctx.effortMenu),
      "effort_unlock_popup"
    );
  }
};

const implicitMediumSelect = async (ctx) => {
  // Auto (and some everyday SKUs) have no Thinking-level rows — medium is implicit.
  await closePickerIfOpen();
  const label = readActiveModelLabel();
  if (!chipMatches(label, ctx.model)) {
    debugThrow(
      ctx.debug,
      `model chip mismatch after select: requested=${ctx.model} chip=${label || "none"}. ` +
        `Available unlocked: ${formatAvailable(ctx.items)}`,
      "model_chip_mismatch"
    );
  }
  return { model: ctx.want, effort: ctx.wantEffort, label, effort_implicit: true };
};

const selectEffortAfterModel = async (ctx) => {
  // After model click the overlay may still be settling — wait for stable effort rows
  // before clicking (do not click while overlay is closing). Nested High is opened
  // by openThinkingLevelIfNeeded (one Thinking submenu click per settle).
  const beforeEffort = selectBailIfOutOfTime(ctx.opts, ctx.want, ctx.wantEffort);
  if (beforeEffort) return { done: beforeEffort };
  const effortMenu = await waitEffortRowsStable(ctx.opts);
  let seenEffortLabels = discoverEffortLevelsSeen(allMenuItemsMerged()).labels;
  if (!seenEffortLabels.length) {
    seenEffortLabels = effortMenu.map((i) => i.label);
  }
  ctx.effortMenu = effortMenu;
  ctx.seenEffortLabels = seenEffortLabels;

  const effortItem = effortMenu.find((i) => matchWantEffort(i, ctx.wantEffort));
  if (effortItem) {
    await clickSelectEffort(ctx, effortItem);
    return { done: null };
  }
  if (
    !effortMenu.length &&
    (ctx.wantEffort === DEFAULT_EFFORT || ctx.wantEffort === "medium")
  ) {
    return { done: await implicitMediumSelect(ctx) };
  }
  // Honest error: never claim wantEffort without a click or embedded match.
  debugThrow(
    ctx.debug,
    `effort not found: ${ctx.effort || ctx.wantEffort}. ` +
      formatEffortAvailability(seenEffortLabels, effortMenu),
    "effort_not_found"
  );
};

const recheckEffortOnChip = async (ctx, label, stuckEffort) => {
  try {
    const beforeRecheck = selectBailIfOutOfTime(ctx.opts, ctx.want, ctx.wantEffort);
    if (beforeRecheck) return { bail: beforeRecheck };
    await openPicker(ctx.opts);
    await sleepGauss(ctx.opts, Gauss.effortSettle);
    const rows = await waitEffortRowsStable(ctx.opts);
    const selected = rows.find(
      (i) =>
        matchWantEffort(i, ctx.wantEffort) &&
        (i.el?.getAttribute?.("aria-checked") === "true" ||
          i.el?.getAttribute?.("aria-selected") === "true" ||
          /selected|checked|active/i.test(i.el?.className || ""))
    );
    label = readActiveModelLabel() || label;
    stuckEffort = effortFromLabel(label);
    if (stuckEffort !== ctx.wantEffort && !selected) {
      // One more chip read after close.
      await closePickerIfOpen();
      await H.sleep(sampleGauss(Gauss.effortSettle));
      label = readActiveModelLabel() || label;
      stuckEffort = effortFromLabel(label);
    }
    return { label, stuckEffort };
  } catch (err) {
    if (err?.cancelled) throw err;
    /* verification best-effort */
    return { label, stuckEffort };
  } finally {
    await closePickerIfOpen();
  }
};

const verifySelectModelAndEffort = async (ctx) => {
  await closePickerIfOpen();
  await sleepGauss(ctx.opts, { mean: 180, sigma: 40, lo: 90, hi: 320 });
  let label = readActiveModelLabel();
  let stuckEffort = effortFromLabel(label);
  // Reopen/read if chip does not yet show the effort word.
  if (stuckEffort !== ctx.wantEffort) {
    const recheck = await recheckEffortOnChip(ctx, label, stuckEffort);
    if (recheck.bail) return recheck.bail;
    label = recheck.label;
    stuckEffort = recheck.stuckEffort;
  }
  if (!chipMatches(label, ctx.model)) {
    debugThrow(
      ctx.debug,
      `model chip mismatch after select: requested=${ctx.model} chip=${label || "none"}. ` +
        `Available unlocked: ${formatAvailable(ctx.items)}`,
      "model_chip_mismatch"
    );
  }
  if (stuckEffort && stuckEffort !== ctx.wantEffort) {
    debugThrow(
      ctx.debug,
      `effort click did not stick: requested=${ctx.wantEffort} chip_effort=${stuckEffort} ` +
        `chip=${label || "none"}. ` +
        formatEffortAvailability(ctx.seenEffortLabels, ctx.effortMenu),
      "effort_chip_mismatch"
    );
  }
  return { model: ctx.want, effort: ctx.wantEffort, label };
};

const selectModelAndEffort = async (model, effort, opts = {}) => {
  const debug = !!opts.debug;
  if (opts.budgetMs != null && !Number.isFinite(Number(opts.deadlineAt))) {
    opts.deadlineAt = Date.now() + Number(opts.budgetMs);
  }
  const want = slugify(model);
  const wantEffort = selectWantEffort(effort);
  const ctx = {
    model,
    effort,
    opts,
    debug,
    want,
    wantEffort,
    items: [],
    effortMenu: [],
    seenEffortLabels: [],
  };
  try {
    throwIfRemoteAborted();
    const skipped = trySkipSelectModelAndEffort(model, want, wantEffort);
    if (skipped) return skipped;
    const picked = await pickSelectModel(ctx);
    if (picked.done) return picked.done;
    const efforted = await selectEffortAfterModel(ctx);
    if (efforted.done) return efforted.done;
    return await verifySelectModelAndEffort(ctx);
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
