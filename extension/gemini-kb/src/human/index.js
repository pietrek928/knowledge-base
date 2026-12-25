/**
 * Human-like interaction helpers.
 * Prefers chrome.debugger trusted input (isTrusted: true) via the background;
 * falls back to improved synthetic DOM events if debugger is unavailable.
 */
import { TrustedAction, MsgType, sampleGauss, Gauss } from "../shared/constants.js";
import { getRemoteCommandId, pageCursor } from "../content/page_state.js";
import {
  normalizePrompt,
  composeCompareNormalize,
  promptTextsMatch,
  splitTypeAndPaste as splitTypeAndPastePure,
} from "./compose_verify.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const rand = (min, max) => min + Math.random() * (max - min);

const betweenActions = async () => {
  await sleep(sampleGauss(Gauss.betweenActions));
};

// Persist cursor across actions (avoid teleporting ±80px each click).
const cursor = () => pageCursor();

const callTrusted = async (action, payload = {}) => {
  try {
    const commandId = getRemoteCommandId();
    const res = await chrome.runtime.sendMessage({
      type: MsgType.TRUSTED_INPUT,
      action,
      ...payload,
      commandId,
    });
    if (res?.aborted) {
      throw Object.assign(new Error("command cancelled"), {
        cancelled: true,
        aborted: true,
      });
    }
    return res || { ok: false };
  } catch (err) {
    if (err?.aborted || err?.cancelled) throw err;
    return { ok: false, error: String(err?.message ?? err) };
  }
};

/**
 * Focus helper for human actions.
 * @param {{ stealOsFocus?: boolean }} [opts] — false (default): activate tab only
 *   (no OS window focus). true: activate tab + OS window — stalls only.
 */
const focusTab = async ({ stealOsFocus = false } = {}) => {
  let res;
  try {
    res = await chrome.runtime.sendMessage({
      type: MsgType.FOCUS_TAB,
      stealOsFocus: !!stealOsFocus,
    });
  } catch (err) {
    return {
      ok: false,
      stole: false,
      visible: document.visibilityState === "visible",
      error: String(err?.message ?? err),
    };
  }
  // Wait until the document is visible (activate/steal is async across processes).
  const t0 = Date.now();
  while (document.visibilityState !== "visible" && Date.now() - t0 < 2500) {
    await sleep(sampleGauss(120, 35, 60, 220));
  }
  if (stealOsFocus) {
    await sleep(sampleGauss(180, 50, 80, 320));
  } else {
    await sleep(sampleGauss(80, 25, 40, 150));
  }
  const visible = document.visibilityState === "visible";
  return {
    ok: res?.ok !== false,
    stole: !!res?.stole,
    visible,
    error: res?.error,
    quiet: !!res?.quiet,
  };
};

const focusEl = (el) => {
  try {
    el.focus();
  } catch {
    /* ignore */
  }
};

const bezierPoints = (x0, y0, x1, y1, steps) => {
  const cx = x0 + (x1 - x0) * rand(0.2, 0.5) + rand(-40, 40);
  const cy = y0 + (y1 - y0) * rand(0.2, 0.5) + rand(-40, 40);
  const out = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    const x = u * u * x0 + 2 * u * t * cx + t * t * x1;
    const y = u * u * y0 + 2 * u * t * cy + t * t * y1;
    out.push({ x, y });
  }
  return out;
};

const keyMeta = (ch) => {
  if (ch === "\n" || ch === "Enter") {
    // Empty text — CDP "\r" can insert a newline instead of submitting.
    return { key: "Enter", code: "Enter", keyCode: 13, text: "" };
  }
  if (ch === "Escape" || ch === "Esc") {
    return { key: "Escape", code: "Escape", keyCode: 27, text: "" };
  }
  if (ch === "Backspace") {
    return { key: "Backspace", code: "Backspace", keyCode: 8, text: "" };
  }
  if (ch === " ") {
    return { key: " ", code: "Space", keyCode: 32, text: " " };
  }
  const upper = ch.length === 1 && ch !== ch.toLowerCase();
  const letter = ch.length === 1 && /[a-z]/i.test(ch);
  const code = letter ? `Key${ch.toUpperCase()}` : ch.length === 1 ? `Digit${ch}` : ch;
  return {
    key: ch,
    code: letter ? `Key${ch.toUpperCase()}` : code,
    keyCode: letter ? ch.toUpperCase().charCodeAt(0) : ch.charCodeAt(0),
    text: ch,
    shiftKey: upper,
  };
};

const screenXY = (clientX, clientY) => ({
  screenX: Math.round((window.screenX || 0) + clientX),
  screenY: Math.round((window.screenY || 0) + clientY),
});

const dispatchPointer = (el, type, x, y, buttons, prev) => {
  const scr = screenXY(x, y);
  const movementX = prev ? x - prev.x : 0;
  const movementY = prev ? y - prev.y : 0;
  const opts = {
    bubbles: true,
    cancelable: true,
    view: window,
    clientX: x,
    clientY: y,
    screenX: scr.screenX,
    screenY: scr.screenY,
    movementX,
    movementY,
    button: 0,
    buttons: buttons ?? (type === "pointerdown" ? 1 : 0),
    pointerId: 1,
    pointerType: "mouse",
    isPrimary: true,
    detail: type === "click" ? 1 : 0,
  };
  el.dispatchEvent(new PointerEvent(type, opts));
  const mouseType =
    type === "pointerdown" ? "mousedown" : type === "pointerup" ? "mouseup" : "mousemove";
  el.dispatchEvent(new MouseEvent(mouseType, opts));
};

/** Element under the persisted cursor, else the document scroller. */
const scrollElAtCursor = (cur) =>
  document.elementFromPoint(cur.x, cur.y) ||
  document.scrollingElement ||
  document.body;

const humanScroll = async (deltaY) => {
  const cap = sampleGauss(520, 120, 240, 720);
  const sign = deltaY === 0 ? 1 : Math.sign(deltaY);
  const mag = Math.min(Math.abs(deltaY), cap);
  const total = sign * mag;
  const steps = Math.max(3, Math.min(8, Math.round(mag / 80)));
  const cur = cursor();

  const trusted = await callTrusted(TrustedAction.WHEEL, {
    deltaY: total,
    x: cur.x,
    y: cur.y,
    steps,
  });
  if (trusted?.ok) return;

  const step = total / steps;
  for (let i = 0; i < steps; i++) {
    const dy = step + rand(-4, 4);
    const target = scrollElAtCursor(cur);
    target.dispatchEvent(
      new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        view: window,
        deltaY: dy,
        deltaMode: 0,
        clientX: cur.x,
        clientY: cur.y,
      })
    );
    await sleep(sampleGauss(40, 12, 16, 80));
  }
};

/** Prefer a scrollable ancestor of fromEl over document.scrollingElement. */
const resolveScrollRoot = (fromEl) => {
  // Start at parent so a nested <pre>/<code> overflow box is never the chat root.
  let node =
    fromEl && fromEl.nodeType === 1 ? fromEl.parentElement : null;
  const minH = window.innerHeight * 0.4;
  while (node && node !== document.documentElement) {
    if (node.scrollHeight > node.clientHeight + 8 && node.clientHeight >= minH) {
      const oy = getComputedStyle(node).overflowY;
      if (oy === "auto" || oy === "scroll" || oy === "overlay") return node;
    }
    node = node.parentElement;
  }
  return document.scrollingElement || document.body;
};

/** Wheel over root’s content area; last-resort scrollTop if wheel is a no-op. */
const humanScrollInRoot = async (root, deltaY) => {
  if (!root) {
    await humanScroll(deltaY);
    return;
  }
  const rect = root.getBoundingClientRect();
  const cur = cursor();
  const x = Math.max(
    8,
    Math.min(window.innerWidth - 8, rect.left + rect.width * 0.5)
  );
  const y = Math.max(
    8,
    Math.min(window.innerHeight - 8, rect.top + rect.height * 0.5)
  );
  cur.x = x;
  cur.y = y;
  const before = root.scrollTop;
  await humanScroll(deltaY);
  if (Math.abs(root.scrollTop - before) < 2 && Math.abs(deltaY) > 40) {
    root.scrollTop = before + deltaY;
  }
};

const scrollIntoViewHuman = async (el) => {
  for (let iter = 0; iter < 3; iter++) {
    const rect = el.getBoundingClientRect();
    const mid = rect.top + rect.height / 2;
    const targetY = window.innerHeight * 0.45;
    const delta = mid - targetY;
    if (Math.abs(delta) <= 40) return;
    await humanScroll(delta);
    if (iter < 2) await sleep(sampleGauss(320, 90, 160, 640));
  }
};

/**
 * Short up-then-down (or reverse) wheel on a scroll root — keepalive activity,
 * not a single jump to bottom.
 */
const humanScrollNudge = async (root) => {
  const target = root || resolveScrollRoot(document.body);
  const upFirst = Math.random() < 0.55;
  const a = Math.round(sampleGauss(180, 50, 90, 320));
  const b = Math.round(sampleGauss(220, 60, 110, 380));
  await humanScrollInRoot(target, upFirst ? -a : a);
  await sleep(sampleGauss(220, 60, 100, 400));
  await humanScrollInRoot(target, upFirst ? b : -b);
};

/** Trusted pointer move onto el (no press) — CDK nested menus often open on hover. */
const humanMoveTo = async (el) => {
  if (!el) throw new Error("humanMoveTo: missing element");
  await scrollIntoViewHuman(el);
  const rect = el.getBoundingClientRect();
  const x = rect.left + rect.width * rand(0.3, 0.7);
  const y = rect.top + rect.height * rand(0.3, 0.7);
  const cur = cursor();
  const path = bezierPoints(cur.x, cur.y, x, y, Math.floor(rand(10, 20)));
  const trusted = await callTrusted(TrustedAction.MOVE, {
    path: path.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) })),
  });
  cur.x = x;
  cur.y = y;
  if (trusted?.ok) return;
  const skipWalk = document.visibilityState !== "visible" || !document.hasFocus();
  if (!skipWalk) {
    let prev = { x: cur.x, y: cur.y };
    for (const p of path) {
      const target = document.elementFromPoint(p.x, p.y) || el;
      dispatchPointer(target, "pointermove", p.x, p.y, 0, prev);
      prev = p;
      await sleep(sampleGauss(12, 4, 6, 28));
    }
  } else {
    dispatchPointer(el, "pointermove", x, y, 0, cur);
  }
  el.dispatchEvent(
    new MouseEvent("mouseover", {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: x,
      clientY: y,
    })
  );
  el.dispatchEvent(
    new MouseEvent("mouseenter", {
      bubbles: false,
      cancelable: true,
      view: window,
      clientX: x,
      clientY: y,
    })
  );
};

const clickPathFor = (cur, x, y, direct) =>
  // Submit / composer recovery: one move to the target — no bezier walk.
  direct
    ? [{ x: Math.round(x), y: Math.round(y) }]
    : bezierPoints(cur.x, cur.y, x, y, Math.floor(rand(14, 28))).map((p) => ({
        x: Math.round(p.x),
        y: Math.round(p.y),
      }));

const throwForceCdpClick = (trusted) => {
  throw Object.assign(
    new Error(
      `forceCdp click failed: ${trusted?.reason || trusted?.error || "not ok"}`
    ),
    {
      cdpTimeout: !!trusted?.cdpTimeout,
      cdpMethod: trusted?.cdpMethod,
      cdpType: trusted?.cdpType,
    }
  );
};

/** CDP-ok path: focus the target and return the trusted result. */
const humanClickCdpOk = (el, trusted) => {
  try {
    el.focus();
  } catch {
    /* ignore */
  }
  return trusted;
};

const walkClickPath = async (el, path) => {
  const cur = cursor();
  let prev = { x: cur.x, y: cur.y };
  for (const p of path) {
    const target = document.elementFromPoint(p.x, p.y) || el;
    dispatchPointer(target, "pointermove", p.x, p.y, 0, prev);
    prev = p;
    await sleep(sampleGauss(12, 4, 6, 28));
  }
  await sleep(sampleGauss(50, 15, 30, 80));
};

const dispatchSyntheticClick = (el, x, y, skipWalk) => {
  dispatchPointer(el, "pointerdown", x, y, 1, { x, y });
  return skipWalk;
};

const finishSyntheticClick = async (el, x, y, skipWalk) => {
  if (!skipWalk) await sleep(sampleGauss(70, 20, 40, 120));
  dispatchPointer(el, "pointerup", x, y, 0, { x, y });
  const scr = screenXY(x, y);
  el.dispatchEvent(
    new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: x,
      clientY: y,
      screenX: scr.screenX,
      screenY: scr.screenY,
      detail: 1,
      button: 0,
      buttons: 0,
    })
  );
  try {
    el.focus();
  } catch {
    /* ignore */
  }
};

/**
 * Hidden or unfocused tab: Chrome clamps timers (≥1s/point). Skip the bezier
 * walk so a failed picker open does not burn minutes — one direct click,
 * then return so callers (openPicker) can steal focus and retry.
 */
const humanClickSynthetic = async (el, path, x, y) => {
  const skipWalk = document.visibilityState !== "visible" || !document.hasFocus();
  if (!skipWalk) await walkClickPath(el, path);
  dispatchSyntheticClick(el, x, y, skipWalk);
  await finishSyntheticClick(el, x, y, skipWalk);
};

const humanClick = async (el, opts = {}) => {
  if (!el) throw new Error("humanClick: missing element");
  const forceCdp = !!opts.forceCdp;
  const direct = !!opts.direct;
  await scrollIntoViewHuman(el);
  const rect = el.getBoundingClientRect();
  const x = rect.left + rect.width * rand(0.25, 0.75);
  const y = rect.top + rect.height * rand(0.25, 0.75);
  const cur = cursor();
  const path = clickPathFor(cur, x, y, direct);

  const trusted = await callTrusted(TrustedAction.CLICK, {
    path,
    x: Math.round(x),
    y: Math.round(y),
    ...(forceCdp ? { forceCdp: true } : {}),
    ...(direct ? { direct: true } : {}),
  });
  cur.x = x;
  cur.y = y;
  if (trusted?.ok) return humanClickCdpOk(el, trusted);
  // Submit Send fallback must be CDP-trusted; never synthesize.
  if (forceCdp) throwForceCdpClick(trusted);
  await humanClickSynthetic(el, path, x, y);
};

const setNativeValue = (el, value) => {
  const proto =
    el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, "value");
  if (desc?.set) desc.set.call(el, value);
  else el.value = value;
};

/**
 * Modern CE editing without deprecated document.execCommand.
 * Selection/Range mutates the DOM; InputEvent (beforeinput + input) notifies
 * framework listeners (Angular/Gemini). Trusted CDP path remains preferred.
 */
const fireEditorInput = (el, inputType, data = null) => {
  try {
    el.dispatchEvent(
      new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        composed: true,
        inputType,
        data,
      })
    );
  } catch {
    /* InputEvent ctor / beforeinput unsupported */
  }
  try {
    el.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        composed: true,
        inputType,
        data,
      })
    );
  } catch {
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }
};

const selectionIn = (el) => {
  const sel = window.getSelection?.();
  if (!sel) return null;
  if (sel.rangeCount && el.contains(sel.anchorNode)) return sel;
  try {
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
    return sel;
  } catch {
    return null;
  }
};

const selectAllIn = (el) => {
  const sel = window.getSelection?.();
  if (!sel) return false;
  try {
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
    return true;
  } catch {
    return false;
  }
};

/** Insert plain text at caret (newlines → <br>). Replaces any selection. */
const insertPlainAtCaret = (el, text, inputType = "insertText") => {
  const data = String(text ?? "");
  const sel = selectionIn(el);
  if (!sel || !sel.rangeCount) return false;
  try {
    const range = sel.getRangeAt(0);
    range.deleteContents();
    const frag = document.createDocumentFragment();
    const parts = data.split("\n");
    let lastNode = null;
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) {
        lastNode = document.createElement("br");
        frag.appendChild(lastNode);
      }
      if (parts[i]) {
        lastNode = document.createTextNode(parts[i]);
        frag.appendChild(lastNode);
      }
    }
    if (!lastNode && data === "") {
      // no-op insert (used after select-all clear)
      fireEditorInput(el, inputType, data || null);
      return true;
    }
    range.insertNode(frag);
    if (lastNode) {
      range.setStartAfter(lastNode);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    fireEditorInput(el, inputType, data || null);
    return true;
  } catch {
    return false;
  }
};

const clearContentEditable = (el) => {
  if (!selectAllIn(el)) return false;
  const sel = window.getSelection?.();
  if (!sel?.rangeCount) return false;
  try {
    const range = sel.getRangeAt(0);
    range.deleteContents();
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    fireEditorInput(el, "deleteByCut", null);
    return true;
  } catch {
    return false;
  }
};

const splitTypeAndPaste = (text) =>
  splitTypeAndPastePure(text, () => Math.random());

const fireKeyPairFallback = async (el, ch) => {
  const meta = keyMeta(ch);
  el.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: meta.key,
      code: meta.code,
      keyCode: meta.keyCode,
      which: meta.keyCode,
      bubbles: true,
      cancelable: true,
      shiftKey: !!meta.shiftKey,
    })
  );
  await sleep(sampleGauss(55, 15, 35, 110));
  el.dispatchEvent(
    new KeyboardEvent("keyup", {
      key: meta.key,
      code: meta.code,
      keyCode: meta.keyCode,
      which: meta.keyCode,
      bubbles: true,
      cancelable: true,
      shiftKey: !!meta.shiftKey,
    })
  );
};

const composerText = (el) => {
  if (!el) return "";
  if (el.isContentEditable || el.getAttribute("contenteditable") === "true") {
    return (el.innerText || el.textContent || "").replace(/\u00a0/g, " ");
  }
  return String(el.value || "");
};

/** True when composer holds the intended prompt (Quill-aware squash compare). */
const composerHasPrompt = (el, text) =>
  promptTextsMatch(composerText(el), text);

const clearComposerSync = (el, isCE) => {
  if (!isCE && (el.tagName === "TEXTAREA" || el.tagName === "INPUT")) {
    setNativeValue(el, "");
    fireEditorInput(el, "deleteByCut", null);
    return;
  }
  // Avoid textContent wipe (breaks Angular CE binding).
  if (clearContentEditable(el)) return;
  if (normalizePrompt(composerText(el))) {
    selectAllIn(el);
    insertPlainAtCaret(el, "", "insertText");
  }
};

/** Clear Quill/CE; if text remains after a tick, one CDP select-all + Backspace. */
const clearComposer = async (el, isCE) => {
  clearComposerSync(el, isCE);
  await sleep(sampleGauss(90, 25, 40, 180));
  if (!normalizePrompt(composerText(el))) return;
  focusEl(el);
  selectAllIn(el);
  const wiped = await callTrusted(TrustedAction.KEY, keyMeta("Backspace"));
  if (wiped?.ok) {
    await sleep(sampleGauss(80, 20, 40, 160));
    return;
  }
  // Last resort without Enter: empty insert after select-all.
  selectAllIn(el);
  insertPlainAtCaret(el, "", "insertText");
};

const waitComposerHasPrompt = async (el, full) => {
  let lastLen = normalizePrompt(composerText(el)).length;
  let grewExtra = false;
  for (let i = 0; i < 4; i++) {
    if (composerHasPrompt(el, full)) return true;
    await sleep(sampleGauss(220, 60, 100, 420));
    const len = normalizePrompt(composerText(el)).length;
    if (len > lastLen) {
      lastLen = len;
      if (!grewExtra) {
        grewExtra = true;
        // One extra sample while Quill is still painting.
        await sleep(sampleGauss(280, 70, 120, 500));
        if (composerHasPrompt(el, full)) return true;
        lastLen = normalizePrompt(composerText(el)).length;
      }
    }
  }
  return composerHasPrompt(el, full);
};

const buildTypeDelays = (chars) =>
  chars.map((_, i) => {
    let d = sampleGauss(75, 25, 40, 140);
    if (i > 0 && i % Math.floor(rand(8, 14)) === 0) d += sampleGauss(280, 80, 150, 550);
    if (".?!,".includes(chars[i])) d += sampleGauss(160, 50, 80, 320);
    return Math.round(d);
  });

const missingPromptError = (el, full, why, primary) => {
  const haveRaw = composerText(el);
  const have = composeCompareNormalize(haveRaw);
  const want = composeCompareNormalize(full);
  const okBit =
    primary == null
      ? ""
      : ` primary.ok=${primary.ok === true} cdpTimeout=${!!primary.cdpTimeout}`;
  return Object.assign(
    new Error(
      `composer missing full prompt after ${why} ` +
        `(have ${have.length} chars, want ${want.length} squashed, raw ${full.length})${okBit}`
    ),
    { composeFailed: true, cdpTimeout: !!primary?.cdpTimeout }
  );
};

const combineTrustedPrimary = (typed, pasted) => ({
  ok: !!(typed?.ok !== false && pasted?.ok !== false),
  skipped: !!(typed?.skipped || pasted?.skipped),
  cdpTimeout: !!(typed?.cdpTimeout || pasted?.cdpTimeout),
  typedOk: typed?.ok !== false,
  pastedOk: pasted?.ok !== false,
});

/** Paste-stall recovery: steal once, paste remainder (type remainder if still stuck). */
const recoverPasteStallAfterSteal = async (el, full, pastePart) => {
  await focusTab({ stealOsFocus: true });
  focusEl(el);
  const recovery = await callTrusted(TrustedAction.PASTE, { text: pastePart });
  if (await waitComposerHasPrompt(el, full)) return;
  // Visible but insertText still fails: type remainder (no newlines) once.
  if (
    recovery?.cdpTimeout &&
    document.visibilityState === "visible" &&
    !/[\r\n]/.test(pastePart)
  ) {
    const remChars = Array.from(pastePart);
    await callTrusted(TrustedAction.TYPE, {
      text: pastePart,
      delays: remChars.map(() => Math.round(sampleGauss(55, 18, 30, 110))),
    });
    if (await waitComposerHasPrompt(el, full)) return;
  }
  throw Object.assign(
    missingPromptError(el, full, "paste stall after steal", {
      ok: false,
      cdpTimeout: true,
    }),
    { cdpTimeout: true, composeFailed: true }
  );
};

/** Non-timeout CDP stall: wait for growth, then clear + one full PASTE. */
const recoverCdpStallFullPaste = async (el, isCE, full) => {
  // Do not clear while Quill is still growing.
  const lenBefore = normalizePrompt(composerText(el)).length;
  await sleep(sampleGauss(200, 50, 100, 380));
  const lenAfter = normalizePrompt(composerText(el)).length;
  if (lenAfter > lenBefore) {
    if (await waitComposerHasPrompt(el, full)) return;
  }
  await clearComposer(el, isCE);
  focusEl(el);
  const recovery = await callTrusted(TrustedAction.PASTE, { text: full });
  if (await waitComposerHasPrompt(el, full)) return;
  throw Object.assign(
    missingPromptError(el, full, "CDP stall", {
      ok: false,
      cdpTimeout: !!recovery?.cdpTimeout,
    }),
    { cdpTimeout: !!recovery?.cdpTimeout }
  );
};

/** Unexpected miss after ok CDP — one paste recovery, then fail. */
const recoverUnexpectedMiss = async (el, isCE, full, primary) => {
  await clearComposer(el, isCE);
  focusEl(el);
  await callTrusted(TrustedAction.PASTE, { text: full });
  if (await waitComposerHasPrompt(el, full)) return;
  throw missingPromptError(el, full, "type/paste", primary);
};

const humanType = async (el, text) => {
  if (!el) throw new Error("humanType: missing element");
  await humanClick(el);
  await sleep(sampleGauss(180, 50, 100, 350));
  el.focus();

  const isCE = el.isContentEditable || el.getAttribute("contenteditable") === "true";
  const full = String(text ?? "");
  const { typePart, pastePart } = splitTypeAndPaste(full);
  if (/[\r\n]/.test(typePart)) {
    throw new Error("humanType: typePart must not contain newlines");
  }

  await clearComposer(el, isCE);

  const typeChars = Array.from(typePart);
  const typeDelays = buildTypeDelays(typeChars);

  // Always slow-type the prefix first; paste only the remainder (never skip TYPE).
  let typed = { ok: true };
  let pasted = { ok: true };
  if (typePart) {
    typed = await callTrusted(TrustedAction.TYPE, {
      text: typePart,
      delays: typeDelays,
    });
  }
  if (pastePart) {
    pasted = await callTrusted(TrustedAction.PASTE, { text: pastePart });
  }
  const primary = combineTrustedPrimary(typed, pasted);

  if (await waitComposerHasPrompt(el, full)) return;

  // insertText paste timed out after a good prefix — steal once, paste remainder only.
  if (primary.cdpTimeout && pastePart && !typed?.cdpTimeout) {
    await recoverPasteStallAfterSteal(el, full, pastePart);
    return;
  }

  // Other CDP timeouts — throw so composePromptInGemini can steal + retry humanType.
  if (primary.cdpTimeout) {
    throw Object.assign(missingPromptError(el, full, "CDP timeout", primary), {
      cdpTimeout: true,
      composeFailed: true,
    });
  }

  // CDP stall (non-timeout): clear then one full PASTE only — no re-type.
  const cdpFailed = primary && !primary.ok && !primary.skipped;
  if (cdpFailed) {
    await recoverCdpStallFullPaste(el, isCE, full);
    return;
  }

  // Unexpected miss after ok CDP — one paste recovery, then fail.
  await recoverUnexpectedMiss(el, isCE, full, primary);
};

const humanKey = async (el, key, opts = {}) => {
  if (el) {
    focusEl(el);
  }
  const requireCdp = !!opts.requireCdp;
  const meta = { ...keyMeta(key), ...(opts.modifiers || {}) };
  if (opts.ctrlKey) meta.ctrlKey = true;
  if (opts.metaKey) meta.metaKey = true;
  if (opts.altKey) meta.altKey = true;
  if (opts.shiftKey) meta.shiftKey = true;
  const trusted = await callTrusted(TrustedAction.KEY, meta);
  if (trusted?.ok) return;
  if (requireCdp) {
    throw Object.assign(
      new Error(
        `CDP key failed: ${trusted?.reason || trusted?.error || "not ok"}`
      ),
      {
        cdpTimeout: !!trusted?.cdpTimeout,
        cdpMethod: trusted?.cdpMethod,
        cdpType: trusted?.cdpType,
      }
    );
  }
  if (el) await fireKeyPairFallback(el, key === "Enter" ? "\n" : key);
};

/**
 * Paste an image into the focused composer via clipboard write + Ctrl/Cmd+V.
 * @param {Element} el composer element
 * @param {{ mime: string, data_base64: string, name?: string }} image
 */
const humanPasteImage = async (el, image) => {
  if (!el) throw new Error("humanPasteImage: missing element");
  if (!image?.data_base64 && !image?.dataBase64) {
    throw new Error("humanPasteImage: missing data_base64");
  }
  await humanClick(el, { forceCdp: true, direct: true });
  await sleep(sampleGauss(160, 45, 80, 300));
  focusEl(el);
  const trusted = await callTrusted(TrustedAction.PASTE, {
    image: {
      mime: image.mime || image.contentType || "image/png",
      data_base64: image.data_base64 || image.dataBase64,
      name: image.name || "",
    },
  });
  if (trusted?.ok) return trusted;
  throw Object.assign(
    new Error(
      `image paste failed: ${trusted?.reason || trusted?.error || "not ok"}`
    ),
    {
      imagePasteFailed: true,
      cdpTimeout: !!trusted?.cdpTimeout,
      cdpMethod: trusted?.cdpMethod,
      cdpType: trusted?.cdpType,
    }
  );
};

const wanderPointer = async () => {
  const cur = cursor();
  const x = Math.max(20, Math.min(window.innerWidth - 20, cur.x + rand(-120, 120)));
  const y = Math.max(20, Math.min(window.innerHeight - 20, cur.y + rand(-80, 80)));
  const path = bezierPoints(cur.x, cur.y, x, y, Math.floor(rand(8, 16)));
  const trusted = await callTrusted(TrustedAction.MOVE, {
    path: path.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) })),
  });
  cur.x = x;
  cur.y = y;
  if (trusted?.ok) return;
  let prev = { x: cur.x, y: cur.y };
  for (const p of path) {
    const target = document.elementFromPoint(p.x, p.y) || document.body;
    dispatchPointer(target, "pointermove", p.x, p.y, 0, prev);
    prev = p;
    await sleep(sampleGauss(14, 5, 8, 30));
  }
};

export {
  sleep,
  rand,
  sampleGauss,
  betweenActions,
  humanScroll,
  resolveScrollRoot,
  humanScrollInRoot,
  humanScrollNudge,
  scrollIntoViewHuman,
  humanClick,
  humanMoveTo,
  humanType,
  humanKey,
  humanPasteImage,
  focusTab,
  wanderPointer,
  composerText,
  composerHasPrompt,
};
