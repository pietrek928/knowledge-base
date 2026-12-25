/**
 * Background: ingest POSTs, chrome.storage tracking, weekly sweep,
 * remote-command poll loop against the knowledge-base server.
 */
import {
  CommandKind,
  CAPABILITIES,
  TrustedAction,
  EventType,
  CommandStatus,
  ExtractSource,
  MsgType,
  sampleGauss,
} from "../shared/constants.js";

const CONTENT_FILES = ["build-meta.js", "content.js"];

const DEFAULTS = {
  kbUrl: "http://127.0.0.1:9099",
  autoSave: true,
  lastSweepAt: null,
  chats: {},
  browserId: null,
  account: null,
  captchaBlockedUntil: 0,
  captchaStrikes: 0,
  captchaNeedsUser: false,
  lastQueryAt: 0,
  nextQueryAfter: 0,
  lastReplyChars: 0,
  // Off by default: debugger banner resizes the viewport and is an anti-bot tell.
  trustedInput: false,
};

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const ALARM_NAME = "gemini_kb_weekly";
const HEARTBEAT_ALARM = "gemini_kb_heartbeat";
const CDP_CMD_TIMEOUT_MS = 5000;
/** Concurrent remote commands (exclusive Gemini tabs) per extension instance. */
const MAX_INFLIGHT = 2;

/** Ephemeral SW mutables — single owner (not chrome.storage). */
class SwRuntime {
  contentHash = "";
  reloadForHashScheduled = false;
  pendingReloadForHash = false;
  remoteInFlight = 0;
  pollRunning = false;
  /** @type {Map<string, { tabId: number|null, honorQueryGap?: boolean }>} */
  inFlight = new Map();
  lastBusyHeartbeatAt = 0;
  backoffUntil = 0;
  lastRegisterOk = null;
  /** Command ids whose CDP must stop. Per-command — never a process-wide flag. */
  cdpAborted = new Set();
  /** Tab ids this extension opened via chrome.tabs.create (sweep may close only these). */
  extensionCreatedTabIds = new Set();
  /**
   * Serialize findOrCreateTab + tabId bind. Without this, two reuse-path
   * commands both see empty inFlightTabIds() while tabId is still null and
   * can bind the same Gemini tab.
   * @type {Promise<void>}
   */
  tabAcquireTail = Promise.resolve();

  isBusy() {
    return this.inFlight.size > 0;
  }

  /** Run fn exclusively vs other tab acquires (queues; does not drop errors). */
  withTabAcquire(fn) {
    const run = this.tabAcquireTail.then(() => fn());
    this.tabAcquireTail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  atCapacity() {
    return this.inFlight.size >= MAX_INFLIGHT;
  }

  inFlightTabIds() {
    const ids = new Set();
    for (const meta of this.inFlight.values()) {
      if (meta?.tabId != null) ids.add(meta.tabId);
    }
    return ids;
  }

  /** Command currently bound to this Gemini tab, if any. */
  commandIdForTab(tabId) {
    if (tabId == null) return null;
    for (const [id, meta] of this.inFlight) {
      if (meta?.tabId === tabId) return id;
    }
    return null;
  }

  abortCdp(commandId) {
    if (commandId) this.cdpAborted.add(String(commandId));
  }

  noteExtensionCreatedTab(tabId) {
    if (tabId != null) this.extensionCreatedTabIds.add(tabId);
  }

  forgetExtensionCreatedTab(tabId) {
    if (tabId != null) this.extensionCreatedTabIds.delete(tabId);
  }

  isCdpAborted(commandId) {
    return !!(commandId && this.cdpAborted.has(String(commandId)));
  }

  beginRemote() {
    this.remoteInFlight += 1;
  }

  endRemote() {
    this.remoteInFlight = Math.max(0, this.remoteInFlight - 1);
    this.maybeReloadForHash();
  }

  maybeReloadForHash() {
    if (!this.pendingReloadForHash || this.reloadForHashScheduled || this.remoteInFlight > 0) {
      return;
    }
    this.pendingReloadForHash = false;
    this.reloadForHashScheduled = true;
    log("build-meta contentHash changed (deferred); chrome.runtime.reload()");
    try {
      chrome.runtime.reload();
    } catch (err) {
      this.reloadForHashScheduled = false;
      logWarn("runtime.reload failed", String(err?.message ?? err));
    }
  }

  noteContentHash(next) {
    const prev = this.contentHash;
    this.contentHash = next || "";
    if (prev && next && prev !== next && !this.reloadForHashScheduled) {
      if (this.remoteInFlight > 0) {
        this.pendingReloadForHash = true;
        log("build-meta contentHash changed; defer reload until remote idle", {
          prev,
          next,
          remoteInFlight: this.remoteInFlight,
        });
      } else {
        this.reloadForHashScheduled = true;
        log("build-meta contentHash changed; chrome.runtime.reload()", { prev, next });
        try {
          chrome.runtime.reload();
        } catch (err) {
          this.reloadForHashScheduled = false;
          logWarn("runtime.reload failed", String(err?.message ?? err));
        }
      }
    }
  }
}

const SW = (globalThis.__KB_SW_RUNTIME ||= new SwRuntime());

const log = (...args) => {
  console.log("[gemini-kb]", ...args);
};

const logWarn = (...args) => {
  console.warn("[gemini-kb]", ...args);
};

const getState = async () => {
  const data = await chrome.storage.local.get(Object.keys(DEFAULTS));
  return { ...DEFAULTS, ...data, chats: data.chats || {} };
};

const setState = async (patch) => {
  await chrome.storage.local.set(patch);
};

const isoNow = () => {
  return new Date().toISOString();
};

const uuid = () => {
  return crypto.randomUUID();
};

const ensureBrowserId = async () => {
  const state = await getState();
  if (state.browserId) return state.browserId;
  const browserId = uuid();
  await setState({ browserId });
  return browserId;
};

const kbFetch = async (path, options = {}) => {
  const { kbUrl } = await getState();
  const base = String(kbUrl || DEFAULTS.kbUrl).replace(/\/$/, "");
  const res = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      "content-type": "application/json",
      ...(options.headers || {}),
    },
  });
  return res;
};

const healthOk = async () => {
  try {
    const res = await kbFetch("/health");
    return res.ok;
  } catch {
    return false;
  }
};

const sleep = (ms) => {
  return new Promise((r) => setTimeout(r, ms));
};

/** Sleep a Gaussian duration (never a flat constant). */
const sleepGauss = (mean, sigma, min, max) => sleep(sampleGauss(mean, sigma, min, max));

/** @type {Set<number>} */
const debuggerSessions = new Set();
/**
 * Per-tab detach chain tip. New detaches append so waiters always see the
 * latest native detach; attach must not claim while any tip is outstanding.
 * @type {Map<number, Promise<void>>}
 */
const debuggerDetachInflight = new Map();

const DEBUGGER_ATTACH_MS = 4000;
/** Soft wait for callers (dbg timeout path) — may return before native settle. */
const DEBUGGER_DETACH_MS = 1500;
/** Hard fence before attach/claim — never treat timer win as settled. */
const DEBUGGER_DETACH_SETTLE_MS = 6000;

const detachTimeoutError = () =>
  Object.assign(new Error("debugger detach timed out"), { cdpTimeout: true });

/**
 * Wait until no detach is in flight for tabId. Re-reads the chain tip each
 * loop so a second detach cannot hide behind a resolved snapshot.
 * Throws cdpTimeout if native detach does not settle in time — never claims.
 */
const awaitDetachSettled = async (tabId) => {
  const deadline = Date.now() + DEBUGGER_DETACH_SETTLE_MS;
  while (debuggerDetachInflight.has(tabId)) {
    const tip = debuggerDetachInflight.get(tabId);
    const left = deadline - Date.now();
    if (left <= 0) throw detachTimeoutError();
    let timer = null;
    try {
      await Promise.race([
        tip,
        new Promise((r) => {
          timer = setTimeout(r, left);
        }),
      ]);
    } finally {
      if (timer != null) clearTimeout(timer);
    }
    // Timer won while the same tip is still mapped → not settled.
    if (debuggerDetachInflight.get(tabId) === tip) throw detachTimeoutError();
  }
};

const debuggerDetach = async (tabId) => {
  if (tabId == null) return;
  // Drop immediately so dbg timeout callers are not pinned on a stuck detach.
  debuggerSessions.delete(tabId);
  // Chain: a second detach must not overwrite an in-flight native detach.
  const prev = debuggerDetachInflight.get(tabId) || Promise.resolve();
  const raw = prev.catch(() => {}).then(() =>
    chrome.debugger.detach({ tabId }).then(
      () => {},
      () => {}
    )
  );
  debuggerDetachInflight.set(tabId, raw);
  raw.finally(() => {
    if (debuggerDetachInflight.get(tabId) === raw) {
      debuggerDetachInflight.delete(tabId);
    }
  });
  // Soft wait for the caller; attach uses awaitDetachSettled (hard fence).
  let timer = null;
  try {
    await Promise.race([
      raw,
      new Promise((r) => {
        timer = setTimeout(r, DEBUGGER_DETACH_MS);
      }),
    ]);
  } finally {
    if (timer != null) clearTimeout(timer);
  }
};

const claimDebuggerSession = (tabId) => {
  // Never claim while a detach is still outstanding.
  if (debuggerDetachInflight.has(tabId)) {
    throw detachTimeoutError();
  }
  debuggerSessions.add(tabId);
};

const debuggerAttach = async (tabId) => {
  if (tabId == null) return false;
  // Stale set after a late detach — clear before reclaiming.
  if (debuggerSessions.has(tabId) && debuggerDetachInflight.has(tabId)) {
    debuggerSessions.delete(tabId);
  }
  if (debuggerSessions.has(tabId) && !debuggerDetachInflight.has(tabId)) {
    return true;
  }
  // Hard fence: must fully settle the detach chain (throws on timeout).
  await awaitDetachSettled(tabId);
  if (debuggerSessions.has(tabId)) return true;

  let timer = null;
  try {
    await Promise.race([
      chrome.debugger.attach({ tabId }, "1.3"),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(
            Object.assign(new Error("debugger attach timed out"), {
              cdpTimeout: true,
            })
          );
        }, DEBUGGER_ATTACH_MS);
      }),
    ]);
    // Detach may have started while attach was in flight — settle then re-attach.
    if (debuggerDetachInflight.has(tabId)) {
      await awaitDetachSettled(tabId);
      await chrome.debugger.attach({ tabId }, "1.3");
    }
    claimDebuggerSession(tabId);
    return true;
  } catch (err) {
    const msg = String(err?.message ?? err);
    if (/already attached/i.test(msg)) {
      if (debuggerDetachInflight.has(tabId)) {
        await awaitDetachSettled(tabId);
        try {
          await chrome.debugger.attach({ tabId }, "1.3");
        } catch (err2) {
          const m2 = String(err2?.message ?? err2);
          if (!/already attached/i.test(m2)) {
            logWarn("debugger re-attach after detach failed", m2);
            return false;
          }
        }
      }
      claimDebuggerSession(tabId);
      return true;
    }
    if (err?.cdpTimeout) {
      logWarn("debugger attach/detach timeout", msg);
      void debuggerDetach(tabId);
      throw err;
    }
    logWarn("debugger attach failed", msg);
    return false;
  } finally {
    if (timer != null) clearTimeout(timer);
  }
};

const cdpCommandId = (tabId, commandId) =>
  commandId || (tabId != null ? SW.commandIdForTab(tabId) : null);

const assertCdpNotAborted = (commandId) => {
  if (!SW.isCdpAborted(commandId)) return;
  throw Object.assign(new Error("cdp aborted"), { aborted: true });
};

const dbg = async (tabId, method, params, commandId) => {
  const cid = cdpCommandId(tabId, commandId);
  assertCdpNotAborted(cid);
  let timer = null;
  try {
    return await Promise.race([
      chrome.debugger.sendCommand({ tabId }, method, params),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const cdpType =
            params && typeof params === "object" && params.type != null
              ? String(params.type)
              : undefined;
          const msg = cdpType
            ? `cdp timeout: ${method} ${cdpType}`
            : `cdp timeout: ${method}`;
          reject(
            Object.assign(new Error(msg), {
              cdpTimeout: true,
              cdpMethod: method,
              ...(cdpType ? { cdpType } : {}),
            })
          );
        }, CDP_CMD_TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    const aborted = !!(err?.aborted || SW.isCdpAborted(cid));
    const msg = String(err?.message ?? err);
    // Stale set after a late detach — drop so the next attach reclaims.
    if (/not attached|detached|Debugger is not attached/i.test(msg)) {
      debuggerSessions.delete(tabId);
    }
    if (err?.cdpTimeout || aborted) {
      try {
        await debuggerDetach(tabId);
      } catch {
        /* ignore */
      }
    }
    if (aborted && !err?.aborted) {
      throw Object.assign(err instanceof Error ? err : new Error("cdp aborted"), { aborted: true });
    }
    throw err;
  } finally {
    if (timer != null) clearTimeout(timer);
  }
};

const trustedMovePath = async (tabId, path, commandId) => {
  const cid = cdpCommandId(tabId, commandId);
  for (const p of path || []) {
    assertCdpNotAborted(cid);
    await dbg(
      tabId,
      "Input.dispatchMouseEvent",
      {
        type: "mouseMoved",
        x: p.x,
        y: p.y,
        button: "none",
      },
      cid
    );
    await sleep(sampleGauss(12, 4, 6, 28));
  }
};

const cdpBringToFront = async (tabId, commandId) => {
  if (tabId == null) return false;
  try {
    const attached =
      debuggerSessions.has(tabId) || (await debuggerAttach(tabId));
    if (!attached && !debuggerSessions.has(tabId)) return false;
    await dbg(
      tabId,
      "Page.bringToFront",
      {},
      cdpCommandId(tabId, commandId)
    );
    return true;
  } catch (err) {
    logWarn("Page.bringToFront failed", String(err?.message ?? err));
    return false;
  }
};

const dispatchDirectClick = async (tabId, x, y, cid) => {
  assertCdpNotAborted(cid);
  await dbg(
    tabId,
    "Input.dispatchMouseEvent",
    {
      type: "mouseMoved",
      x,
      y,
      button: "none",
    },
    cid
  );
  await sleep(sampleGauss(50, 15, 30, 80));
  assertCdpNotAborted(cid);
  await dbg(
    tabId,
    "Input.dispatchMouseEvent",
    {
      type: "mousePressed",
      x,
      y,
      button: "left",
      clickCount: 1,
    },
    cid
  );
  await sleep(sampleGauss(70, 20, 40, 120));
  assertCdpNotAborted(cid);
  await dbg(
    tabId,
    "Input.dispatchMouseEvent",
    {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      clickCount: 1,
    },
    cid
  );
};

const runTrustedClick = async (tabId, { path, x, y, direct }, cid) => {
  if (direct) {
    await dispatchDirectClick(tabId, x, y, cid);
    return;
  }
  if (path?.length) await trustedMovePath(tabId, path, cid);
  await sleep(sampleGauss(50, 15, 30, 80));
  assertCdpNotAborted(cid);
  await dbg(
    tabId,
    "Input.dispatchMouseEvent",
    {
      type: "mousePressed",
      x,
      y,
      button: "left",
      clickCount: 1,
    },
    cid
  );
  await sleep(sampleGauss(70, 20, 40, 120));
  assertCdpNotAborted(cid);
  await dbg(
    tabId,
    "Input.dispatchMouseEvent",
    {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      clickCount: 1,
    },
    cid
  );
};

const trustedClick = async (tabId, { path, x, y, direct }, commandId) => {
  const cid = cdpCommandId(tabId, commandId);
  assertCdpNotAborted(cid);
  if (!(await debuggerAttach(tabId))) return false;

  try {
    await runTrustedClick(tabId, { path, x, y, direct }, cid);
    return true;
  } catch (err) {
    if (!err?.cdpTimeout || err?.aborted) throw err;
    // One retry total: timeout already detached; re-attach, bring to front, direct click.
    await debuggerAttach(tabId);
    await cdpBringToFront(tabId, cid);
    await dispatchDirectClick(tabId, x, y, cid);
    return true;
  }
};

const trustedType = async (tabId, { text, delays }, commandId) => {
  const cid = cdpCommandId(tabId, commandId);
  assertCdpNotAborted(cid);
  if (!(await debuggerAttach(tabId))) return false;
  const chars = Array.from(String(text || ""));
  for (let i = 0; i < chars.length; i++) {
    assertCdpNotAborted(cid);
    const ch = chars[i];
    const delay = (delays && delays[i]) || Math.round(sampleGauss(75, 25, 40, 140));
    if (ch === "\n" || ch === "\r") {
      // Bare Enter submits Gemini; insert a newline without sending.
      await dbg(tabId, "Input.insertText", { text: "\n" }, cid);
    } else {
      await dbg(
        tabId,
        "Input.dispatchKeyEvent",
        {
          type: "keyDown",
          text: ch,
          unmodifiedText: ch,
        },
        cid
      );
      await sleep(sampleGauss(40, 12, 25, 80));
      assertCdpNotAborted(cid);
      await dbg(
        tabId,
        "Input.dispatchKeyEvent",
        {
          type: "keyUp",
          text: ch,
          unmodifiedText: ch,
        },
        cid
      );
    }
    await sleep(delay);
  }
  return true;
};

/** CDP modifiers bitfield: Alt=1, Ctrl=2, Meta=4, Shift=8. */
const cdpModifiers = (meta = {}) => {
  let m = 0;
  if (meta.altKey) m |= 1;
  if (meta.ctrlKey) m |= 2;
  if (meta.metaKey) m |= 4;
  if (meta.shiftKey) m |= 8;
  return m;
};

const normalizeImageB64 = (data_base64, mimeHint) => {
  const type = String(mimeHint || "image/png").split(";")[0].trim() || "image/png";
  let b64 = String(data_base64 || "").replace(/\s+/g, "");
  const dataUrl = /^data:([^;,]+)?(;base64)?,(.+)$/i.exec(b64);
  if (dataUrl) b64 = dataUrl[3] || "";
  return { type, b64 };
};

/** Hidden-tab clipboard.write can hang forever — bound it inside the inject. */
const ATTACH_CLIPBOARD_MS = 4000;
/** Whole attach inject must not burn the CLI hard timeout. */
const ATTACH_SCRIPT_MS = 6000;

/**
 * Page inject: seed the clipboard with an image. Chrome serializes only this
 * function — keep it self-contained (globalThis + args, no SW-scope helpers).
 */
const seedClipboardImage = async (imageMime, imageB64, clipboardMs) => {
  const doc = globalThis.document;
  const ClipboardItemCtor = globalThis.ClipboardItem;
  try {
    const bin = atob(imageB64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    if (!bytes.length) throw new Error("decoded image is empty");

    // Chrome clipboard image writes accept image/png only. JPEG (and other
    // types) hang or reject — transcode before ClipboardItem.
    const type = String(imageMime || "image/png").split(";")[0].trim().toLowerCase();
    const src = new Blob([bytes], { type: type || "application/octet-stream" });
    let pngBlob = src;
    if (type !== "image/png") {
      const createBitmap = globalThis.createImageBitmap;
      if (!createBitmap) throw new Error("createImageBitmap unavailable");
      const bitmap = await createBitmap(src);
      try {
        const canvas = doc.createElement("canvas");
        canvas.width = bitmap.width || 1;
        canvas.height = bitmap.height || 1;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("canvas 2d unavailable");
        ctx.drawImage(bitmap, 0, 0);
        pngBlob = await new Promise((resolve, reject) => {
          canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("png transcode failed"))), "image/png");
        });
      } finally {
        try { bitmap.close(); } catch { /* ignore */ }
      }
    }

    const composer = doc?.activeElement?.isContentEditable
      ? doc.activeElement
      : doc?.querySelector?.(
          'div[contenteditable="true"][aria-label*="prompt" i], rich-textarea div[contenteditable="true"], div[contenteditable="true"], textarea'
        );
    try { composer?.focus?.(); } catch { /* ignore */ }

    // Bound — hidden tabs can leave clipboard.write pending forever.
    let clipboardOk = false;
    let timedOut = false;
    let error = "";
    if (ClipboardItemCtor && globalThis.navigator?.clipboard?.write) {
      try {
        const raced = await Promise.race([
          globalThis.navigator.clipboard
            .write([new ClipboardItemCtor({ "image/png": Promise.resolve(pngBlob) })])
            .then(() => "ok"),
          new Promise((resolve) => setTimeout(() => resolve("timeout"), clipboardMs)),
        ]);
        if (raced === "timeout") timedOut = true;
        else clipboardOk = raced === "ok";
      } catch (err) {
        clipboardOk = false;
        error = String(err?.message ?? err);
      }
    } else {
      error = "clipboard.write unavailable";
    }
    return { ok: true, clipboardOk, timedOut, error, bytes: pngBlob.size || bytes.length, mime: "image/png" };
  } catch (err) {
    return { ok: false, clipboardOk: false, timedOut: false, error: String(err?.message ?? err), bytes: 0, mime: imageMime };
  }
};

const raceAttachScript = async (scriptP) => {
  let scriptTimer = null;
  try {
    return await Promise.race([
      scriptP.then((rows) => ({ kind: "ok", rows })),
      new Promise((resolve) => {
        scriptTimer = setTimeout(
          () => resolve({ kind: "timeout" }),
          ATTACH_SCRIPT_MS
        );
      }),
    ]);
  } finally {
    if (scriptTimer != null) clearTimeout(scriptTimer);
  }
};

/**
 * Seed the page clipboard with an image (no deprecated execCommand).
 * trustedPaste always follows with CDP Ctrl/Cmd+V.
 */
const attachComposerImage = async (tabId, { mime, data_base64, name }, commandId) => {
  const cid = cdpCommandId(tabId, commandId);
  assertCdpNotAborted(cid);
  const { type, b64 } = normalizeImageB64(data_base64, mime);
  if (!b64) throw new Error("image paste missing data_base64");
  if (!chrome.scripting?.executeScript) {
    throw new Error("chrome.scripting.executeScript unavailable for image attach");
  }
  void name;
  const scriptP = chrome.scripting.executeScript({
    target: { tabId },
    world: "ISOLATED",
    // Runs in the page — use globalThis.* so the SW eslint env stays clean.
    func: seedClipboardImage,
    args: [type, b64, ATTACH_CLIPBOARD_MS],
  });
  const raced = await raceAttachScript(scriptP);
  assertCdpNotAborted(cid);
  if (raced?.kind === "timeout") {
    throw Object.assign(new Error("image attach script timed out"), {
      cdpTimeout: true,
    });
  }
  const [{ result } = {}] = raced?.rows || [];
  if (!result?.ok) {
    throw Object.assign(new Error(result?.error || "image attach failed"), {
      cdpTimeout: !!result?.cdpTimeout,
    });
  }
  return result;
};

/** Bulk insert (paste-like) via CDP — text uses insertText; images use clipboard + Ctrl+V. */
const trustedPaste = async (tabId, msg, commandId) => {
  const cid = cdpCommandId(tabId, commandId);
  assertCdpNotAborted(cid);
  const image = msg?.image;
  if (image && (image.data_base64 || image.dataBase64)) {
    const mime = image.mime || image.contentType || "image/png";
    const data_base64 = image.data_base64 || image.dataBase64;
    const name = image.name || "";
    const attach = await attachComposerImage(
      tabId,
      { mime, data_base64, name },
      cid
    );
    await sleep(sampleGauss(160, 45, 80, 300));
    assertCdpNotAborted(cid);
    if (!attach?.clipboardOk) {
      const detail = attach?.error ? `: ${attach.error}` : "";
      throw Object.assign(new Error(`image clipboard write failed${detail}`), {
        cdpTimeout: !!attach?.timedOut,
      });
    }
    let isMac = false;
    try {
      const info = await chrome.runtime.getPlatformInfo();
      isMac = info?.os === "mac";
    } catch {
      /* platform unknown — keep non-mac modifiers */
    }
    return trustedKey(
      tabId,
      {
        key: "v",
        code: "KeyV",
        keyCode: 86,
        text: "",
        ctrlKey: !isMac,
        metaKey: isMac,
      },
      cid
    );
  }
  if (!(await debuggerAttach(tabId))) return false;
  const chunk = String(msg?.text || "");
  if (!chunk) return true;
  await dbg(tabId, "Input.insertText", { text: chunk }, cid);
  return true;
};

const trustedKey = async (tabId, meta, commandId) => {
  const cid = cdpCommandId(tabId, commandId);
  assertCdpNotAborted(cid);
  if (!(await debuggerAttach(tabId))) return false;
  const key = meta.key || "Enter";
  const code = meta.code || key;
  const keyCode =
    meta.keyCode ||
    (key === "Enter" ? 13 : key === "Escape" ? 27 : key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
  const modifiers = cdpModifiers(meta);
  const hasMod = modifiers !== 0;
  const isEnter = key === "Enter";
  // Enter: never send "\r" text (Gemini may treat it as newline, not submit).
  // Avoid inserting a literal "v" when Ctrl/Meta is held for paste.
  const textPayload = hasMod || isEnter ? "" : meta.text || undefined;
  const payloadBase = {
    key,
    code,
    windowsVirtualKeyCode: keyCode,
    nativeVirtualKeyCode: keyCode,
    modifiers,
    text: textPayload,
    unmodifiedText: textPayload,
  };
  await dbg(
    tabId,
    "Input.dispatchKeyEvent",
    {
      type: "keyDown",
      ...payloadBase,
    },
    cid
  );
  await sleep(sampleGauss(50, 15, 30, 90));
  assertCdpNotAborted(cid);
  await dbg(
    tabId,
    "Input.dispatchKeyEvent",
    {
      type: "keyUp",
      ...payloadBase,
      text: undefined,
      unmodifiedText: undefined,
    },
    cid
  );
  return true;
};

const trustedWheel = async (tabId, { deltaY, x, y, steps }, commandId) => {
  const cid = cdpCommandId(tabId, commandId);
  assertCdpNotAborted(cid);
  if (!(await debuggerAttach(tabId))) return false;
  const n = Math.max(1, steps || 6);
  const step = (deltaY || 0) / n;
  for (let i = 0; i < n; i++) {
    assertCdpNotAborted(cid);
    await dbg(
      tabId,
      "Input.dispatchMouseEvent",
      {
        type: "mouseWheel",
        x: x || 400,
        y: y || 400,
        deltaX: 0,
        deltaY: step + sampleGauss(0, 2, -4, 4),
      },
      cid
    );
    await sleep(sampleGauss(40, 12, 16, 80));
  }
  return true;
};

const handleTrustedInput = async (tabId, msg) => {
  if (!tabId) return { ok: false, error: "no tab" };
  if (msg.action === TrustedAction.DETACH) {
    await debuggerDetach(tabId);
    return { ok: true };
  }
  const commandId = msg.commandId || SW.commandIdForTab(tabId);
  if (SW.isCdpAborted(commandId)) return { ok: false, aborted: true };
  const state = await getState();
  // TYPE/PASTE/KEY always use CDP: synthetic InputEvent does not stick in
  // Gemini's Angular contenteditable, and submit Enter must be trusted.
  // forceCdp: one-shot Send-button click after a missed Enter (not global click).
  // trustedInput still gates MOVE/WHEEL and normal CLICK (debugger banner).
  const alwaysCdp =
    msg.action === TrustedAction.TYPE ||
    msg.action === TrustedAction.PASTE ||
    msg.action === TrustedAction.KEY ||
    (msg.forceCdp === true && msg.action === TrustedAction.CLICK);
  if (!state.trustedInput && !alwaysCdp) {
    return { ok: false, skipped: true, reason: "trustedInput disabled" };
  }
  try {
    switch (msg.action) {
      case TrustedAction.CLICK:
        return { ok: await trustedClick(tabId, msg, commandId) };
      case TrustedAction.MOVE:
        if (!(await debuggerAttach(tabId))) return { ok: false };
        await trustedMovePath(tabId, msg.path || [], commandId);
        return { ok: true };
      case TrustedAction.TYPE:
        return { ok: await trustedType(tabId, msg, commandId) };
      case TrustedAction.PASTE:
        return { ok: await trustedPaste(tabId, msg, commandId) };
      case TrustedAction.KEY:
        return { ok: await trustedKey(tabId, msg, commandId) };
      case TrustedAction.WHEEL:
        return { ok: await trustedWheel(tabId, msg, commandId) };
      default:
        return { ok: false, error: `unknown action ${msg.action}` };
    }
  } catch (err) {
    if (err?.aborted) return { ok: false, aborted: true };
    if (err?.cdpTimeout) {
      logWarn("trusted input CDP timeout", String(err?.message ?? err));
      return {
        ok: false,
        error: String(err?.message ?? err),
        cdpTimeout: true,
        cdpMethod: err.cdpMethod,
        cdpType: err.cdpType,
      };
    }
    logWarn("trusted input failed", String(err?.message ?? err));
    return { ok: false, error: String(err?.message ?? err) };
  }
};

const readingGapMs = (replyChars, promptChars = 0) => {
  // ~220 wpm reading + think pause; floor tens of seconds.
  const words = Math.max(1, Math.round((replyChars || 0) / 5));
  const readMs = (words / 220) * 60_000;
  const think = sampleGauss(12_000, 4_000, 6_000, 25_000);
  const promptBonus = Math.min(20_000, (promptChars || 0) * 15);
  return Math.max(25_000, Math.min(180_000, readMs + think + promptBonus));
};

const scheduleCaptchaBackoff = async (reason = "captcha") => {
  const state = await getState();
  const strikes = (state.captchaStrikes || 0) + 1;
  // 30m, 60m, 120m… capped at 24h
  const minutes = Math.min(24 * 60, 30 * Math.pow(2, Math.min(strikes - 1, 6)));
  const baseMs = minutes * 60_000;
  const until = Date.now() + sampleGauss(baseMs, baseMs * 0.12, baseMs * 0.75, baseMs * 1.25);
  await setState({
    captchaBlockedUntil: until,
    captchaStrikes: strikes,
    captchaNeedsUser: true,
  });
  SW.backoffUntil = until;
  logWarn(
    reason,
    `backoff ~${Math.round((until - Date.now()) / 60_000)}m strike=${strikes}; needs user gesture to clear`
  );
  return until;
};

const reconcileDocs = async () => {
  try {
    const res = await kbFetch("/docs?prefix=gemini/");
    if (!res.ok) {
      logWarn("reconcileDocs HTTP", res.status);
      return;
    }
    const body = await res.json();
    const state = await getState();
    const chats = { ...state.chats };
    for (const doc of body.docs || []) {
      const meta = doc.metadata || {};
      const cid = meta.conversation_id;
      if (!cid) continue;
      const prev = chats[cid] || {};
      chats[cid] = {
        ...prev,
        id: cid,
        path: doc.path,
        title: meta.title || prev.title || cid,
        appUrl: prev.appUrl || `https://gemini.google.com/app/${cid}`,
        contentFingerprint: meta.content_fingerprint || prev.contentFingerprint || null,
        messageCount: meta.message_count ?? prev.messageCount ?? null,
        tracked: true,
        ingestLast: meta.ingest || prev.ingestLast || "unknown",
        lastPushedAt: prev.lastPushedAt || meta.updated_at || null,
        pendingFullSync: prev.pendingFullSync || false,
      };
    }
    await setState({ chats });
  } catch (err) {
    logWarn("reconcileDocs failed", String(err?.message ?? err));
  }
};

const ingestTurns = async ({ conversationId, title, turns, complete, error }) => {
  const state = await getState();
  const chats = { ...state.chats };
  const prev = chats[conversationId] || {};
  const base = {
    id: conversationId,
    title: title || prev.title || conversationId,
    appUrl: prev.appUrl || `https://gemini.google.com/app/${conversationId}`,
    tracked: true,
    lastCheckedAt: isoNow(),
    pendingFullSync: prev.pendingFullSync || false,
    lastPushedAt: prev.lastPushedAt ?? null,
    contentFingerprint: prev.contentFingerprint ?? null,
    messageCount: prev.messageCount ?? null,
    ingestLast: prev.ingestLast || "unknown",
  };

  if (error || !complete) {
    chats[conversationId] = { ...base, pendingFullSync: true };
    await setState({ chats });
    return { ok: false, pending: true, error: error || "incomplete extract" };
  }

  if (!(await healthOk())) {
    chats[conversationId] = { ...base, pendingFullSync: true };
    await setState({ chats });
    return { ok: false, pending: true, error: "KB unreachable" };
  };

  const res = await kbFetch("/ingest/gemini", {
    method: "POST",
    body: JSON.stringify({
      conversation_id: conversationId,
      title,
      ingest: "extension",
      turns,
    }),
  });
  if (!res.ok) {
    const text = await res.text();
    chats[conversationId] = { ...base, pendingFullSync: true };
    await setState({ chats });
    return { ok: false, pending: true, error: text || `HTTP ${res.status}` };
  }
  const body = await res.json();
  chats[conversationId] = {
    ...base,
    path: body.path,
    contentFingerprint: body.content_fingerprint,
    messageCount: body.message_count,
    pendingFullSync: false,
    ingestLast: "extension",
    lastPushedAt: body.skipped ? base.lastPushedAt || isoNow() : isoNow(),
  };
  await setState({ chats });
  return { ok: true, skipped: !!body.skipped, body };
};

const isEligible = (chat, now = Date.now()) => {
  if (!chat || !chat.tracked) return false;
  if (!chat.lastPushedAt) return true;
  if (chat.pendingFullSync) return true;
  const t = Date.parse(chat.lastPushedAt);
  if (Number.isNaN(t)) return true;
  return now - t > WEEK_MS;
};

const ensureAlarm = async () => {
  const existing = await chrome.alarms.get(ALARM_NAME);
  if (!existing) {
    chrome.alarms.create(ALARM_NAME, { periodInMinutes: 60 * 24 });
  }
  const hb = await chrome.alarms.get(HEARTBEAT_ALARM);
  if (!hb) {
    chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: 0.5 });
  }
};

const weeklySweep = async () => {
  // Slow, foreground-only sync — never machine-gun hidden tabs with hNvQHb.
  if (Date.now() < SW.backoffUntil || Date.now() < (await getState()).captchaBlockedUntil) {
    logWarn("weeklySweep skipped (backoff/captcha)");
    return;
  }
  await reconcileDocs();
  const state = await getState();
  const now = Date.now();
  const eligible = Object.values(state.chats || {}).filter((c) => isEligible(c, now));
  for (const chat of eligible.slice(0, 3)) {
    try {
      const opened = await findOrCreateTab(chat.id, { forNew: false });
      const tab = opened.tab;
      await sleep(sampleGauss(4000, 800, 2500, 6000));
      try {
        await waitTabReady(tab.id);
        await chrome.tabs.sendMessage(tab.id, { type: MsgType.PUSH_NOW });
        await sleep(sampleGauss(20_000, 4_000, 12_000, 35_000));
      } catch {
        /* tab may not be ready / logged out */
      }
      // Leave the tab open — closing after scrape is a strong bot tell.
    } catch {
      /* soft fail */
    }
    await sleep(sampleGauss(15_000, 4_000, 8_000, 30_000));
  }
  await setState({ lastSweepAt: isoNow() });
};

const openConversationIds = async () => {
  const tabs = await chrome.tabs.query({ url: "https://gemini.google.com/app/*" });
  const ids = [];
  for (const t of tabs) {
    const m = String(t.url || "").match(/\/app\/([a-f0-9]+)/i);
    if (m) ids.push(m[1].toLowerCase());
  }
  return ids;
};

const registerOrHeartbeat = async () => {
  const browserId = await ensureBrowserId();
  const state = await getState();
  const { kbUrl } = state;
  const conversation_ids = await openConversationIds();
  const body = {
    browser_id: browserId,
    account: state.account || null,
    conversation_ids,
    capabilities: [...CAPABILITIES],
    inflight: SW.inFlight.size,
    max_inflight: MAX_INFLIGHT,
  };
  try {
    const res = await kbFetch("/ext/register", { method: "POST", body: JSON.stringify(body) });
    if (res.status === 429) {
      const wait = sampleGauss(60_000, 12_000, 35_000, 95_000);
      SW.backoffUntil = Date.now() + wait;
      logWarn("register rate-limited (429); backing off", Math.round(wait / 1000), "s");
      SW.lastRegisterOk = false;
      return false;
    }
    if (!res.ok) {
      logWarn("register failed", res.status, await res.text().catch(() => ""));
      SW.lastRegisterOk = false;
      return false;
    }
    if (SW.lastRegisterOk !== true) {
      log(
        "connected to KB",
        kbUrl || DEFAULTS.kbUrl,
        "browser_id=",
        browserId.slice(0, 8),
        "account=",
        state.account || "-"
      );
    }
    SW.lastRegisterOk = true;
    return true;
  } catch (err) {
    if (SW.lastRegisterOk !== false) {
      logWarn("KB unreachable", kbUrl || DEFAULTS.kbUrl, String(err?.message ?? err));
    }
    SW.lastRegisterOk = false;
    return false;
  }
};

const postEvent = async (commandId, type, payload) => {
  try {
    await kbFetch("/ext/events", {
      method: "POST",
      body: JSON.stringify({ command_id: commandId, type, payload: payload || {} }),
    });
  } catch {
    /* soft */
  }
};

/**
 * Activate tab inside its window only — does not focus the OS window.
 * Stall/recovery path only; quiet open/reuse must not call this.
 */
const ensureTabActive = async (tab) => {
  if (!tab?.id) return tab;
  try {
    const updated = await chrome.tabs.update(tab.id, { active: true });
    return updated || tab;
  } catch (err) {
    logWarn("ensureTabActive failed", String(err?.message ?? err));
    return tab;
  }
};

/** Window focused + tab active — stall/recovery only. */
const stealOsFocus = async (tab) => {
  if (!tab?.id) return { ok: false, tab, error: "no tab" };
  try {
    if (tab.windowId != null) {
      await chrome.windows.update(tab.windowId, { focused: true });
    }
    const updated = await chrome.tabs.update(tab.id, { active: true });
    const next = updated || tab;
    const brought = await cdpBringToFront(next.id, SW.commandIdForTab(next.id));
    if (!brought) {
      return { ok: false, tab: next, error: "Page.bringToFront failed" };
    }
    return { ok: true, tab: next };
  } catch (err) {
    const error = String(err?.message ?? err);
    logWarn("stealOsFocus failed", error);
    try {
      await cdpBringToFront(tab.id, SW.commandIdForTab(tab.id));
    } catch {
      /* ignore */
    }
    return { ok: false, tab, error };
  }
};

const createGeminiTab = async (url) => {
  const tab = await chrome.tabs.create({ url, active: false });
  SW.noteExtensionCreatedTab(tab?.id);
  return tab;
};

/**
 * Find or open a Gemini tab without stealing OS focus.
 * New tabs use active:false; reuse does not tabs.update({active:true}).
 * Content quietly activates via FOCUS_TAB; OS steal only on stalls.
 */
const findOrCreateTab = async (conversationId, { forNew, excludeTabIds } = {}) => {
  const excluded =
    excludeTabIds instanceof Set ? excludeTabIds : new Set(excludeTabIds || []);
  const tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
  if (conversationId) {
    const want = conversationId.toLowerCase();
    for (const t of tabs) {
      if (t.id != null && excluded.has(t.id)) continue;
      if (String(t.url || "").toLowerCase().includes(`/app/${want}`)) {
        return { tab: t, created: false };
      }
    }
    // Chrome tab.url can lag the SPA; ping content for the live conversation id.
    for (const t of tabs) {
      if (t.id == null || excluded.has(t.id)) continue;
      try {
        const ping = await chrome.tabs.sendMessage(t.id, { type: MsgType.PING });
        if (String(ping?.conversation_id || "").toLowerCase() === want) {
          return { tab: t, created: false };
        }
      } catch {
        /* tab has no content script yet */
      }
    }
    // Matching tab busy / missing — open in background (do not steal focus).
    const tab = await createGeminiTab(`https://gemini.google.com/app/${want}`);
    return { tab, created: true };
  }
  if (forNew) {
    const tab = await createGeminiTab("https://gemini.google.com/app");
    return { tab, created: true };
  }
  // reuse any free gemini app tab (leave selection alone)
  for (const t of tabs) {
    if (t.id != null && excluded.has(t.id)) continue;
    if (/gemini\.google\.com\/app/i.test(t.url || "")) {
      return { tab: t, created: false };
    }
  }
  const tab = await createGeminiTab("https://gemini.google.com/app");
  return { tab, created: true };
};

const injectContentScripts = async (tabId) => {
  // Needed after extension reload: existing Gemini tabs keep the old page without CS.
  await chrome.scripting.executeScript({
    target: { tabId },
    files: CONTENT_FILES,
  });
};

const wantContentHash = () => {
  try {
    // build-meta.js is not imported into the SW; read from generated global if present,
    // else from the extension URL fetch of build-meta.json (sync via last known).
    return globalThis.__KB_BUILD_META__?.contentHash || SW.contentHash || "";
  } catch {
    return SW.contentHash || "";
  }
};

const refreshContentHashCache = async () => {
  try {
    const url = chrome.runtime.getURL("build-meta.json");
    const res = await fetch(url);
    if (!res.ok) return;
    const meta = await res.json();
    const next = meta.contentHash || "";
    globalThis.__KB_BUILD_META__ = meta;
    SW.noteContentHash(next);
  } catch {
    /* ignore */
  }
};
refreshContentHashCache();

const waitTabReady = async (tabId, timeoutMs = 25000) => {
  const wantBuild = chrome.runtime.getManifest().version;
  await refreshContentHashCache();
  const wantHash = wantContentHash();
  const start = Date.now();
  let injected = false;
  let reloaded = false;
  let buildReloaded = false;
  while (Date.now() - start < timeoutMs) {
    try {
      const ping = await chrome.tabs.sendMessage(tabId, { type: MsgType.PING });
      if (ping && ping.ok) {
        // Unpacked updates leave old content scripts until navigation/reload.
        const buildMismatch = ping.build && ping.build !== wantBuild;
        const hashMismatch =
          wantHash && ping.contentHash && ping.contentHash !== wantHash;
        if ((buildMismatch || hashMismatch) && !buildReloaded) {
          log(
            "content build/hash mismatch",
            { build: ping.build, wantBuild, hash: ping.contentHash, wantHash },
            "reloading tab",
            tabId
          );
          buildReloaded = true;
          reloaded = true;
          await chrome.tabs.reload(tabId);
          await sleepGauss(2200, 500, 1400, 3600);
          continue;
        }
        return ping;
      }
    } catch {
      /* not ready / no receiver */
    }
    if (!injected && Date.now() - start > sampleGauss(1200, 250, 800, 1800)) {
      try {
        await injectContentScripts(tabId);
        injected = true;
        log("injected content scripts into tab", tabId);
        await sleepGauss(550, 120, 300, 900);
        continue;
      } catch (err) {
        logWarn("script inject failed", String(err?.message ?? err));
        injected = true; // don't spam
      }
    }
    // After extension reload, a hard refresh re-runs content_scripts matches.
    if (!reloaded && Date.now() - start > sampleGauss(6000, 900, 4500, 8500)) {
      try {
        log("reloading tab to attach content scripts", tabId);
        await chrome.tabs.reload(tabId);
        reloaded = true;
        await sleepGauss(2200, 500, 1400, 3600);
        continue;
      } catch (err) {
        logWarn("tab reload failed", String(err?.message ?? err));
        reloaded = true;
      }
    }
    await sleepGauss(420, 90, 220, 750);
  }
  throw new Error("content script not ready");
};

const DEBUG_RESPONSE_KEYS = [
  "debug_html",
  "debug_reason",
  "debug_html_length",
  "debug_url",
  "debug_title",
  "debug_menu",
  "fail_diag",
  "composer_text",
];

const pickDebugFields = (src) => {
  if (!src || typeof src !== "object") return {};
  const out = {};
  for (const k of DEBUG_RESPONSE_KEYS) {
    if (src[k] !== undefined) out[k] = src[k];
  }
  return out;
};

const requestFailDiag = async (tabId, extras = {}) => {
  if (tabId == null) return extras && Object.keys(extras).length ? extras : null;
  try {
    const r = await chrome.tabs.sendMessage(tabId, { type: MsgType.FAIL_DIAG });
    if (!r || typeof r !== "object") return extras;
    const failDiag =
      r.fail_diag && typeof r.fail_diag === "object"
        ? { ...r.fail_diag, ...extras, tab_id: extras.tab_id ?? tabId }
        : extras.fail_diag || null;
    return {
      ...pickDebugFields(r),
      ...(failDiag ? { fail_diag: failDiag } : {}),
      ...(r.composer_text != null ? { composer_text: r.composer_text } : {}),
    };
  } catch {
    let url = null;
    let title = null;
    try {
      const tab = await chrome.tabs.get(tabId);
      url = tab?.url || null;
      title = tab?.title || null;
    } catch {
      /* tab gone */
    }
    const failDiag = {
      url,
      title,
      conversation_id: geminiUrlHasCid(url)
        ? (String(url).match(/\/app\/([a-f0-9]+)/i) || [])[1] || null
        : null,
      tab_id: extras.tab_id ?? tabId,
      tab_created: extras.tab_created ?? null,
      last_delta_phase: extras.last_delta_phase ?? null,
      fail_diag_unavailable: true,
    };
    return {
      ...(extras && typeof extras === "object" ? extras : {}),
      fail_diag: failDiag,
    };
  }
};

const geminiUrlHasCid = (url) => /\/app\/[a-f0-9]+(?:[/?#]|$)/i.test(String(url || ""));

const closeTabQuiet = async (tabId) => {
  if (tabId == null) return;
  try {
    await chrome.tabs.remove(tabId);
  } catch {
    /* already gone */
  }
  SW.forgetExtensionCreatedTab(tabId);
};

/** Idle leftover /app tabs with unsent composer text and no conversation id. */
const sweepLeftoverAppTabs = async (exceptTabIds) => {
  const busy = SW.inFlightTabIds();
  let tabs;
  try {
    tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
  } catch {
    return;
  }
  const liveIds = new Set();
  for (const t of tabs) {
    if (t?.id != null) liveIds.add(t.id);
  }
  for (const id of [...SW.extensionCreatedTabIds]) {
    if (liveIds.has(id)) continue;
    try {
      await chrome.tabs.get(id);
    } catch {
      SW.forgetExtensionCreatedTab(id);
    }
  }
  for (const t of tabs) {
    if (t?.id == null) continue;
    if (!SW.extensionCreatedTabIds.has(t.id)) continue;
    if (busy.has(t.id)) continue;
    if (exceptTabIds && exceptTabIds.has(t.id)) continue;
    const url = String(t.url || "");
    if (!/gemini\.google\.com\/app/i.test(url)) continue;
    if (geminiUrlHasCid(url)) continue;
    try {
      const ping = await chrome.tabs.sendMessage(t.id, { type: MsgType.PING });
      if (ping?.conversation_id) continue;
      const leftover = ping?.composer_unsent === true;
      if (!leftover) continue;
      await closeTabQuiet(t.id);
    } catch {
      /* tab has no content script or already closed */
      try {
        await chrome.tabs.get(t.id);
      } catch {
        SW.forgetExtensionCreatedTab(t.id);
      }
    }
  }
};

const assertRemoteAllowed = async (commandId) => {
  const state0 = await getState();
  if (
    state0.captchaNeedsUser ||
    Date.now() < SW.backoffUntil ||
    Date.now() < state0.captchaBlockedUntil
  ) {
    await postEvent(commandId, EventType.ERROR, {
      error: state0.captchaNeedsUser
        ? "captcha backoff active — open the extension popup after solving /sorry"
        : "captcha/backoff active",
      captcha: true,
    });
    return false;
  }
  return true;
};

const paceBeforeRemote = async (kind, meta) => {
  if (kind !== CommandKind.QUERY) {
    await sleepGauss(800, 250, 400, 1600);
    return;
  }
  // honorQueryGap is fixed at claim time (inFlight was 0→1). A second slot
  // must not stall on the shared nextQueryAfter, even if it is claimed
  // before the first command reaches this wait.
  if (!meta?.honorQueryGap) {
    log("parallel query; skip shared reading gap", "inflight", SW.inFlight.size);
    await sleepGauss(450, 120, 200, 900);
    return;
  }
  const state = await getState();
  const until = Math.max(state.nextQueryAfter || 0, state.lastQueryAt || 0);
  const wait = until - Date.now();
  if (wait > 0) {
    log("pacing before query", Math.round(wait / 1000), "s");
    await sleepGauss(wait, wait * 0.08, wait * 0.85, wait * 1.15);
  }
};

const isGeminiAppUrl = (u) => /gemini\.google\.com\/app/i.test(u || "");

/** Bind tabId inside the acquire lock so a peer's exclude set sees it. */
const acquireGeminiTabForCommand = async (params, kind, commandId) => {
  const forNew = kind === CommandKind.QUERY && !params.conversation_id;
  const { tab, created } = await SW.withTabAcquire(async () => {
    const excludeTabIds = SW.inFlightTabIds();
    const opened = await findOrCreateTab(params.conversation_id || null, {
      forNew,
      excludeTabIds,
    });
    const meta = SW.inFlight.get(commandId);
    if (meta && opened.tab?.id != null) meta.tabId = opened.tab.id;
    return opened;
  });
  return { tab, created, forNew };
};

const waitForGeminiAppUrl = async (tab) => {
  let current = tab;
  if (!isGeminiAppUrl(current.url)) {
    for (let i = 0; i < 15; i++) {
      await sleepGauss(380, 90, 180, 700);
      try {
        current = await chrome.tabs.get(current.id);
      } catch {
        break;
      }
      if (isGeminiAppUrl(current.url)) break;
    }
  }
  return current;
};

const ensureGeminiConversation = async (tab, ping, params) => {
  const wantCid = (params.conversation_id || "").toLowerCase() || null;
  let nextPing = ping;
  if (wantCid && nextPing.conversation_id !== wantCid) {
    await chrome.tabs.update(tab.id, { url: `https://gemini.google.com/app/${wantCid}` });
    await sleepGauss(2600, 500, 1600, 4200);
    nextPing = await waitTabReady(tab.id);
  }
  if (wantCid && nextPing.conversation_id !== wantCid) {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline && nextPing.conversation_id !== wantCid) {
      await sleepGauss(420, 90, 220, 750);
      try {
        nextPing = (await chrome.tabs.sendMessage(tab.id, { type: MsgType.PING })) || nextPing;
      } catch {
        nextPing = await waitTabReady(tab.id);
      }
    }
    if (nextPing.conversation_id !== wantCid) {
      throw new Error(
        `tab on wrong conversation: have=${nextPing.conversation_id || "none"} want=${wantCid}`
      );
    }
  }
  return nextPing;
};

/** Open/reuse Gemini tab; forNew creates /app (content ensureNewChat clears remounted threads). */
const openGeminiTabForCommand = async (params, kind, commandId) => {
  const acquired = await acquireGeminiTabForCommand(params, kind, commandId);
  const tab = await waitForGeminiAppUrl(acquired.tab);
  const created = acquired.created;
  const forNew = acquired.forNew;
  await postEvent(commandId, EventType.TAB_OPENED, {
    tabId: tab.id,
    created,
    forNew: !!forNew,
    url: tab.url,
  });
  await sleepGauss(
    created ? 3500 : 1200,
    created ? 600 : 300,
    created ? 2500 : 700,
    created ? 5500 : 2200
  );
  let ping = await waitTabReady(tab.id);
  if (ping.account) await setState({ account: ping.account });
  ping = await ensureGeminiConversation(tab, ping, params);
  await postEvent(commandId, EventType.DELTA, {
    tab_ready: true,
    forNew: !!forNew,
    conversation_id: ping.conversation_id || null,
  });
  return { tab, ping, forNew, created };
};

const createRemoteCommandCtx = (cmd) => ({
  cmd,
  kind: cmd.kind,
  params: cmd.params || {},
  commandId: cmd.id,
  tab: null,
  tabCreated: false,
  tabForNew: false,
  submitted: false,
  lastFailFields: {},
  lastDeltaPhase: null,
  settled: null,
  settleErr: null,
  aborted: false,
  timeoutMs: 0,
  hardMs: 0,
  startedAt: 0,
  idleDeadline: 0,
  hardDeadline: 0,
  lastResponseLen: -1,
  lastThinkingLen: -1,
  lastStatusPollAt: 0,
  onMsg: null,
  sendP: null,
  response: null,
});

const commandTabId = (ctx) => ctx.tab?.id ?? SW.inFlight.get(ctx.commandId)?.tabId ?? null;

const failExtras = (ctx) => ({
  tab_created: ctx.tabCreated,
  tab_id: commandTabId(ctx),
  ...(ctx.lastDeltaPhase ? { last_delta_phase: ctx.lastDeltaPhase } : {}),
});

const mergeFailFields = (ctx, src) => {
  const picked = pickDebugFields(src);
  ctx.lastFailFields = { ...ctx.lastFailFields, ...picked };
  if (src?.fail_diag && typeof src.fail_diag === "object") {
    ctx.lastFailFields.fail_diag = { ...src.fail_diag, ...failExtras(ctx) };
  }
  if (src?.composer_text != null) ctx.lastFailFields.composer_text = src.composer_text;
};

const recoverTabForFailDiag = async (ctx, tabId) => {
  if (ctx.tab) return;
  try {
    ctx.tab = await chrome.tabs.get(tabId);
  } catch {
    /* tab may already be gone */
  }
};

const captureFailEvidence = async (ctx) => {
  const tabId = commandTabId(ctx);
  if (tabId == null) return ctx.lastFailFields;
  await recoverTabForFailDiag(ctx, tabId);
  const got = await requestFailDiag(tabId, failExtras(ctx));
  if (got) mergeFailFields(ctx, got);
  return ctx.lastFailFields;
};

const bumpIdle = (ctx) => {
  ctx.idleDeadline = Math.min(ctx.hardDeadline, Date.now() + ctx.timeoutMs);
};

const detachTabQuiet = async (tabId) => {
  try {
    await debuggerDetach(tabId);
  } catch {
    /* ignore */
  }
};

const sendRemoteCancelQuiet = async (ctx, reason) => {
  try {
    if (ctx.tab?.id) {
      await chrome.tabs.sendMessage(ctx.tab.id, {
        type: MsgType.REMOTE_CANCEL,
        commandId: ctx.commandId,
        reason: reason || "cancelled",
      });
    }
  } catch {
    /* content may already be gone */
  }
};

const signalContentCancel = async (ctx, reason) => {
  ctx.aborted = true;
  // Abort CDP for this command only. Other in-flight slots keep their sessions.
  SW.abortCdp(ctx.commandId);
  if (ctx.tab?.id) await detachTabQuiet(ctx.tab.id);
  await sendRemoteCancelQuiet(ctx, reason);
};

const fetchCommandStatus = async (ctx) => {
  try {
    const res = await kbFetch(`/ext/commands/${encodeURIComponent(ctx.commandId)}`);
    if (!res.ok) return null;
    const body = await res.json();
    return body?.status || null;
  } catch {
    return null;
  }
};

const noteDeltaPhase = (ctx, payload) => {
  const p = payload || {};
  if (p.submit_phase) ctx.lastDeltaPhase = p.submit_phase;
  else if (p.compose_phase) ctx.lastDeltaPhase = p.compose_phase;
};

const bumpIdleOnDelta = (ctx, payload) => {
  const p = payload || {};
  // Composing/generating/len growth only — not empty poll ticks or shrinks.
  if (p.generating || p.composing) bumpIdle(ctx);
  if (typeof p.response_len === "number" && p.response_len > ctx.lastResponseLen) {
    ctx.lastResponseLen = p.response_len;
    bumpIdle(ctx);
  }
  if (typeof p.thinking_len === "number" && p.thinking_len > ctx.lastThinkingLen) {
    ctx.lastThinkingLen = p.thinking_len;
    bumpIdle(ctx);
  }
};

const handleRemoteEvent = (ctx, msg) => {
  if (!msg || msg.type !== MsgType.REMOTE_EVENT || msg.commandId !== ctx.commandId) return;
  if (ctx.aborted) return;
  postEvent(ctx.commandId, msg.eventType, msg.payload);
  noteDeltaPhase(ctx, msg.payload);
  switch (msg.eventType) {
    case EventType.SUBMITTED:
      ctx.submitted = true;
      bumpIdle(ctx);
      break;
    case EventType.TURN:
    case EventType.MODEL_SELECTED:
      bumpIdle(ctx);
      break;
    case EventType.DELTA:
      bumpIdleOnDelta(ctx, msg.payload);
      break;
    default:
      // list-models scrape progress (model_selected phases already handled).
      if (ctx.kind === CommandKind.LIST_MODELS) bumpIdle(ctx);
      break;
  }
};

const salvageLooksReal = (res) => {
  const turns = res?.result?.turns;
  return (
    !!res?.ok &&
    Array.isArray(turns) &&
    res.result?.complete !== false &&
    turns.some(
      (t) =>
        (t.role === "gemini" || t.role === "model") && String(t.text || "").trim()
    )
  );
};

const waitSalvageAfterTimeout = async (ctx) => {
  const graceUntil = Date.now() + 25_000;
  while (!ctx.settled && !ctx.settleErr && Date.now() < graceUntil) {
    await Promise.race([ctx.sendP.catch(() => null), sleepGauss(420, 90, 220, 750)]);
  }
  if (salvageLooksReal(ctx.settled)) {
    ctx.aborted = false;
    return true;
  }
  return false;
};

const postTimeoutEvidenceDelta = async (ctx) => {
  // Surface fail_diag on a DELTA so the reaper / CLI can harvest it during salvage.
  // Do not post TIMEOUT here — salvage success must still be able to DONE.
  if (!ctx.lastFailFields.fail_diag) return;
  try {
    await postEvent(ctx.commandId, EventType.DELTA, {
      ...ctx.lastFailFields,
      timeout_evidence: true,
    });
  } catch {
    /* ignore */
  }
};

const captureTimeoutEvidenceNow = async (ctx) => {
  try {
    await captureFailEvidence(ctx);
  } catch {
    /* ignore */
  }
  await postTimeoutEvidenceDelta(ctx);
};

const turnsLookReal = (turns, complete) => {
  if (!Array.isArray(turns) || !turns.length) return false;
  if (complete === false) return false;
  return turns.some(
    (t) =>
      (t.role === "gemini" || t.role === "model") && String(t.text || "").trim()
  );
};

const initRemoteBudgets = (ctx) => {
  // Idle + hard share broker timeout_s (DELTA must not overrun the CLI budget).
  ctx.timeoutMs =
    Math.max(15, Math.min(600, Number(ctx.cmd.timeout_s) || Number(ctx.params.timeout_s) || 180)) *
    1000;
  ctx.hardMs = ctx.timeoutMs;
  ctx.startedAt = Date.now();
  ctx.idleDeadline = ctx.startedAt + ctx.timeoutMs;
  ctx.hardDeadline = ctx.startedAt + ctx.hardMs;
};

const beginRemoteCommand = async (ctx) => {
  await postEvent(ctx.commandId, EventType.RUNNING, { kind: ctx.kind });
  const opened = await openGeminiTabForCommand(ctx.params, ctx.kind, ctx.commandId);
  ctx.tab = opened.tab;
  ctx.tabCreated = !!opened.created;
  ctx.tabForNew = !!opened.forNew;
  initRemoteBudgets(ctx);
};

const startContentRemote = (ctx) => {
  // Broker pops timeout_s from params; re-attach so content shares the same budget.
  const contentParams = {
    ...ctx.params,
    timeout_s: Math.round(ctx.timeoutMs / 1000),
    tab_created: ctx.tabCreated,
    tab_id: ctx.tab?.id ?? null,
  };
  ctx.sendP = chrome.tabs
    .sendMessage(ctx.tab.id, {
      type: MsgType.REMOTE,
      commandId: ctx.commandId,
      kind: ctx.kind,
      params: contentParams,
    })
    .then((r) => {
      ctx.settled = r;
      return r;
    })
    .catch((err) => {
      ctx.settleErr = err;
      throw err;
    });
};

const handleSettleTimeout = async (ctx, now) => {
  const secs = Math.round((now - ctx.startedAt) / 1000);
  const hard = now >= ctx.hardDeadline;
  await signalContentCancel(ctx, hard ? "timeout_hard" : "timeout_idle");
  await captureTimeoutEvidenceNow(ctx);
  if (await waitSalvageAfterTimeout(ctx)) return;
  throw Object.assign(
    new Error(
      `content command timed out after ${secs}s` +
        (hard ? " (hard cap)" : " (idle — no Gemini progress)")
    ),
    { timeout: true }
  );
};

const handleBrokerAbortStatus = async (ctx, st) => {
  await signalContentCancel(ctx, st);
  await captureTimeoutEvidenceNow(ctx);
  if (st === CommandStatus.TIMEOUT && (await waitSalvageAfterTimeout(ctx))) return;
  throw Object.assign(new Error(`command ${st}`), {
    cancelled: st === CommandStatus.CANCELLED,
    timeout: st === CommandStatus.TIMEOUT,
  });
};

const pollSettleOnce = async (ctx) => {
  const now = Date.now();
  if (now >= ctx.hardDeadline || now >= ctx.idleDeadline) {
    await handleSettleTimeout(ctx, now);
    return;
  }
  // Poll broker so CLI cancel/timeout aborts in-flight content work.
  if (now - ctx.lastStatusPollAt > 900) {
    ctx.lastStatusPollAt = now;
    const st = await fetchCommandStatus(ctx);
    if (st === CommandStatus.CANCELLED || st === CommandStatus.TIMEOUT) {
      await handleBrokerAbortStatus(ctx, st);
      return;
    }
  }
  // Do NOT bumpIdle on empty poll ticks — idle and broker timeout must be able to fire.
  await Promise.race([ctx.sendP.catch(() => null), sleepGauss(420, 90, 220, 750)]);
};

const waitForContentSettle = async (ctx) => {
  startContentRemote(ctx);
  while (!ctx.settled && !ctx.settleErr) {
    await pollSettleOnce(ctx);
  }
  if (ctx.settleErr) throw ctx.settleErr;
  if (ctx.aborted) {
    throw Object.assign(new Error("command cancelled"), { cancelled: true });
  }
  ctx.response = ctx.settled;
};

const markQuerySubmittedFromResponse = (ctx) => {
  if (ctx.kind !== CommandKind.QUERY) return;
  const resultCid =
    ctx.response?.result?.conversation_id || ctx.response?.conversation_id || null;
  if (resultCid) ctx.submitted = true;
};

const postRemoteCaptchaOrCancel = async (ctx) => {
  const response = ctx.response;
  if (response && response.captcha) {
    await scheduleCaptchaBackoff("captcha from content");
    await postEvent(ctx.commandId, EventType.ERROR, {
      error: response.error || "captcha",
      captcha: true,
      ...ctx.lastFailFields,
    });
    return true;
  }
  if (response && response.cancelled) {
    await postEvent(ctx.commandId, EventType.CANCELLED, {
      error: response.error || "command cancelled",
      cancelled: true,
      ...ctx.lastFailFields,
    });
    return true;
  }
  return false;
};

const finishFailedRemoteResponse = async (ctx) => {
  mergeFailFields(ctx, ctx.response);
  if (!ctx.lastFailFields.fail_diag) await captureFailEvidence(ctx);
  if (await postRemoteCaptchaOrCancel(ctx)) return;
  await postEvent(ctx.commandId, EventType.ERROR, {
    error: (ctx.response && ctx.response.error) || "command failed",
    ...ctx.lastFailFields,
  });
};

const rememberQueryDwell = async (ctx, result) => {
  const replyChars = (result.turns || [])
    .filter((t) => t.role === "gemini" || t.role === "model")
    .reduce((n, t) => n + String(t.text || "").length, 0);
  const promptChars = String(ctx.params.text || "").length;
  const gap = readingGapMs(replyChars, promptChars);
  await setState({
    lastQueryAt: Date.now(),
    lastReplyChars: replyChars,
    nextQueryAfter: Date.now() + gap,
    captchaStrikes: 0,
  });
  log("next query after reading dwell", Math.round(gap / 1000), "s");
};

const ingestQueryIfLive = async (ctx, result) => {
  // Live ingest for query / search-with-messages — empty/stale must not look like success.
  if (!turnsLookReal(result.turns, result.complete)) {
    mergeFailFields(ctx, ctx.response);
    await captureFailEvidence(ctx);
    await postEvent(ctx.commandId, EventType.ERROR, {
      error: "stale or empty extract; refusing success",
      conversation_id: result.conversation_id || null,
      turn_count: Array.isArray(result.turns) ? result.turns.length : 0,
      complete: result.complete,
      ...ctx.lastFailFields,
    });
    return false;
  }
  if (result.conversation_id && result.turns) {
    await ingestTurns({
      conversationId: result.conversation_id,
      title: result.title,
      turns: result.turns,
      complete: result.complete !== false,
    });
    await rememberQueryDwell(ctx, result);
  }
  return true;
};

const ingestSearchRpcTurns = async (ctx, result) => {
  const extractRpc = result.source === ExtractSource.RPC || result.source === "rpc";
  if (
    ctx.kind === CommandKind.SEARCH &&
    ctx.params.conversation_id &&
    Array.isArray(result.turns) &&
    result.turns.length &&
    result.complete === true &&
    extractRpc
  ) {
    await ingestTurns({
      conversationId: ctx.params.conversation_id,
      title: result.title || ctx.params.conversation_id,
      turns: result.turns,
      complete: true,
    });
  }
};

const finishRemoteResponse = async (ctx) => {
  markQuerySubmittedFromResponse(ctx);
  if (!ctx.response || !ctx.response.ok) {
    await finishFailedRemoteResponse(ctx);
    return;
  }
  const result = ctx.response.result || {};
  if (ctx.kind === CommandKind.QUERY) {
    if (!(await ingestQueryIfLive(ctx, result))) return;
  }
  await ingestSearchRpcTurns(ctx, result);
  if (ctx.aborted) {
    await captureFailEvidence(ctx);
    await postEvent(ctx.commandId, EventType.CANCELLED, {
      error: "command cancelled",
      ...ctx.lastFailFields,
    });
    return;
  }
  await postEvent(ctx.commandId, EventType.DONE, result);
};

const failRemoteCommand = async (ctx, err) => {
  const msg = String(err?.message ?? err);
  if (/sorry|captcha/i.test(msg)) {
    await scheduleCaptchaBackoff("captcha exception");
  }
  await captureFailEvidence(ctx);
  const phaseBit = ctx.lastDeltaPhase ? { last_delta_phase: ctx.lastDeltaPhase } : {};
  if (err?.cancelled) {
    await postEvent(ctx.commandId, EventType.CANCELLED, {
      error: msg,
      cancelled: true,
      ...phaseBit,
      ...ctx.lastFailFields,
    });
  } else if (err?.timeout) {
    await postEvent(ctx.commandId, EventType.TIMEOUT, {
      error: msg,
      ...phaseBit,
      ...ctx.lastFailFields,
    });
  } else {
    await postEvent(ctx.commandId, EventType.ERROR, {
      error: msg,
      ...phaseBit,
      ...ctx.lastFailFields,
    });
  }
};

const recoverRemoteTab = async (ctx) => {
  // After successful submit, keep the tab for --conversation-id reuse.
  // Failed New-chat queries close the tab this command created (evidence first).
  if (ctx.tab?.id) return;
  const fallbackId = commandTabId(ctx);
  if (fallbackId == null) return;
  try {
    ctx.tab = await chrome.tabs.get(fallbackId);
  } catch {
    ctx.tab = { id: fallbackId };
  }
};

const refreshTabUrl = async (tab) => {
  let tabUrl = tab.url || "";
  try {
    const fresh = await chrome.tabs.get(tab.id);
    if (fresh?.url) tabUrl = fresh.url;
  } catch {
    /* tab may already be gone */
  }
  return tabUrl;
};

const pingLeftoverTab = async (tabId) => {
  let pingCid = null;
  let pingGenerating = false;
  let pingUserQueries = 0;
  try {
    const ping = await chrome.tabs.sendMessage(tabId, { type: MsgType.PING });
    pingCid = ping?.conversation_id || null;
    pingGenerating = !!ping?.generating;
    pingUserQueries = Number(ping?.user_query_count || 0);
  } catch {
    /* content script may already be gone */
  }
  return { pingCid, pingGenerating, pingUserQueries };
};

const closeFailedNewChatTab = async (ctx) => {
  if (!ctx.lastFailFields.fail_diag) {
    try {
      await captureFailEvidence(ctx);
    } catch {
      /* ignore */
    }
  }
  // New-chat leftovers with no conversation id are unused; keep live threads.
  const tabUrl = await refreshTabUrl(ctx.tab);
  const { pingCid, pingGenerating, pingUserQueries } = await pingLeftoverTab(ctx.tab.id);
  const submitLanded = pingGenerating || pingUserQueries > 0;
  if (submitLanded) ctx.submitted = true;
  if (
    ctx.kind === CommandKind.QUERY &&
    ctx.tabForNew &&
    !ctx.submitted &&
    !geminiUrlHasCid(tabUrl) &&
    !pingCid &&
    !submitLanded
  ) {
    await closeTabQuiet(ctx.tab.id);
  }
  try {
    await sweepLeftoverAppTabs(new Set(ctx.tab?.id != null ? [ctx.tab.id] : []));
  } catch {
    /* ignore */
  }
};

const sweepUnsubmittedQueryTabs = async () => {
  try {
    await sweepLeftoverAppTabs();
  } catch {
    /* ignore */
  }
};

const cleanupRemoteTab = async (ctx) => {
  await recoverRemoteTab(ctx);
  if (ctx.tab && ctx.tab.id) {
    await detachTabQuiet(ctx.tab.id);
    if (ctx.kind === CommandKind.QUERY && !ctx.submitted) {
      await closeFailedNewChatTab(ctx);
    }
  } else if (ctx.kind === CommandKind.QUERY && !ctx.submitted) {
    await sweepUnsubmittedQueryTabs();
  }
};

const runRemoteCommandBody = async (ctx) => {
  await beginRemoteCommand(ctx);
  ctx.onMsg = (msg) => handleRemoteEvent(ctx, msg);
  chrome.runtime.onMessage.addListener(ctx.onMsg);
  try {
    await waitForContentSettle(ctx);
  } finally {
    chrome.runtime.onMessage.removeListener(ctx.onMsg);
  }
  await finishRemoteResponse(ctx);
};

const runRemoteCommand = async (cmd) => {
  const ctx = createRemoteCommandCtx(cmd);
  SW.beginRemote();
  try {
    if (!(await assertRemoteAllowed(ctx.commandId))) return;
    await paceBeforeRemote(ctx.kind, SW.inFlight.get(ctx.commandId));
    try {
      await runRemoteCommandBody(ctx);
    } catch (err) {
      await failRemoteCommand(ctx, err);
    } finally {
      await cleanupRemoteTab(ctx);
    }
  } finally {
    SW.endRemote();
  }
};

const maybeBusyHeartbeat = async () => {
  if (!SW.isBusy()) return;
  if (Date.now() - SW.lastBusyHeartbeatAt <= sampleGauss(15_000, 3_000, 10_000, 22_000)) {
    return;
  }
  SW.lastBusyHeartbeatAt = Date.now();
  try {
    await registerOrHeartbeat();
  } catch {
    /* soft */
  }
};

const pollOnce = async () => {
  // At capacity: skip claim; refresh last_seen so broker TTL (60s) does not
  // drop browsers[] during long query/pacing (heartbeat alarm alone can miss).
  if (SW.atCapacity()) {
    await maybeBusyHeartbeat();
    await sleepGauss(520, 120, 280, 900);
    return null;
  }
  // Under capacity but still running: keep last_seen fresh between polls.
  await maybeBusyHeartbeat();
  if (Date.now() < SW.backoffUntil) {
    await sleepGauss(2100, 450, 1200, 3500);
    return null;
  }
  const browserId = await ensureBrowserId();
  let res;
  try {
    const waitS = Math.max(8, Math.min(25, Math.round(sampleGauss(18, 4, 10, 24))));
    res = await kbFetch(
      `/ext/poll?browser_id=${encodeURIComponent(browserId)}&wait_s=${waitS}`
    );
  } catch (err) {
    logWarn("poll failed", String(err?.message ?? err));
    await sleepGauss(3200, 700, 1600, 5500);
    return null;
  }
  if (res.status === 204) return null;
  if (res.status === 429) {
    const wait = sampleGauss(60_000, 12_000, 35_000, 95_000);
    SW.backoffUntil = Date.now() + wait;
    logWarn("poll rate-limited (429); backing off", Math.round(wait / 1000), "s");
    return null;
  }
  if (!res.ok) {
    logWarn("poll HTTP", res.status);
    await sleepGauss(2100, 450, 1200, 3500);
    return null;
  }
  const cmd = await res.json();
  if (!cmd || !cmd.id) return null;
  return cmd;
};

const onRemoteCommandSettled = async (cmd) => {
  // Free the slot as soon as the command settles (cancel included).
  // Leave cdpAborted set for this id so a late trusted-input turn
  // cannot resume CDP after the slot is gone. New ids are unaffected.
  SW.inFlight.delete(cmd.id);
  await sleepGauss(600, 150, 300, 1200);
};

const logRemoteCommandFailure = (cmd, err) => {
  logWarn(
    "runRemoteCommand failed",
    cmd.id?.slice?.(0, 8) || cmd.id,
    String(err?.message ?? err)
  );
};

const claimAndLaunch = (cmd) => {
  // Broker already claimed — always run (do not orphan even if we raced to capacity).
  log("claimed command", cmd.kind, cmd.id?.slice?.(0, 8) || cmd.id);
  // Serial query (nothing else claimed) keeps the reading gap. A second
  // slot skips it — decided here, before either command awaits pacing.
  const honorQueryGap = cmd.kind === CommandKind.QUERY && SW.inFlight.size === 0;
  SW.inFlight.set(cmd.id, { tabId: null, honorQueryGap });
  SW.lastBusyHeartbeatAt = Date.now();
  // Tracked promise — do not serialize the entire poll loop on one await.
  const runP = runRemoteCommand(cmd)
    .catch((err) => logRemoteCommandFailure(cmd, err))
    .finally(() => onRemoteCommandSettled(cmd));
  void runP;
};

const pollLoop = async () => {
  if (SW.pollRunning) return;
  SW.pollRunning = true;
  log("poll loop started");
  try {
    while (true) {
      const cmd = await pollOnce();
      if (!cmd) continue;
      claimAndLaunch(cmd);
      // Brief yield so a second slot can claim without spinning hot.
      await sleepGauss(180, 50, 80, 350);
    }
  } finally {
    SW.pollRunning = false;
    logWarn("poll loop stopped; restarting");
    // restart later
    setTimeout(() => pollLoop(), sampleGauss(2200, 500, 1200, 4000));
  }
};

chrome.tabs.onRemoved.addListener((tabId) => {
  SW.forgetExtensionCreatedTab(tabId);
});

chrome.runtime.onInstalled.addListener(async () => {
  const state = await getState();
  await setState(state);
  await ensureBrowserId();
  await ensureAlarm();
  await reconcileDocs();
  await registerOrHeartbeat();
  pollLoop();
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureAlarm();
  await ensureBrowserId();
  await registerOrHeartbeat();
  pollLoop();
  const state = await getState();
  const last = state.lastSweepAt ? Date.parse(state.lastSweepAt) : 0;
  if (!last || Date.now() - last > WEEK_MS) {
    weeklySweep();
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) weeklySweep();
  if (alarm.name === HEARTBEAT_ALARM) registerOrHeartbeat();
});

const stealFocusConsideringPeers = async (tab) => {
  // Peer in-flight + window already focused → activate tab only (no thrash).
  if (SW.inFlight.size > 1 && tab.windowId != null) {
    try {
      const win = await chrome.windows.get(tab.windowId);
      if (win?.focused) {
        const activated = await ensureTabActive(tab);
        const brought = await cdpBringToFront(tab.id, SW.commandIdForTab(tab.id));
        return brought
          ? { ok: true, tab: activated, skippedPeer: true }
          : {
              ok: false,
              tab: activated,
              error: "Page.bringToFront failed",
              skippedPeer: true,
            };
      }
      return await stealOsFocus(tab);
    } catch {
      return await stealOsFocus(tab);
    }
  }
  return await stealOsFocus(tab);
};

const handleTrustedInputMsg = async (msg, sender, sendResponse) => {
  const tabId = sender.tab?.id;
  sendResponse(await handleTrustedInput(tabId, msg));
};

const handleFocusTabMsg = async (msg, sender, sendResponse) => {
  // Quiet (default): activate tab only (no OS window focus).
  // stealOsFocus: true — window + tab; stalls / recovery only.
  const tab = sender.tab;
  if (!tab?.id) {
    sendResponse({ ok: false, error: "no tab" });
    return;
  }
  if (msg.stealOsFocus) {
    const steal = await stealFocusConsideringPeers(tab);
    sendResponse({
      ok: !!steal?.ok,
      stole: !!steal?.ok,
      error: steal?.ok ? undefined : steal?.error || "steal failed",
    });
  } else {
    await ensureTabActive(tab);
    sendResponse({ ok: true, quiet: true, stole: false });
  }
};

const handleClearCaptchaGateMsg = async (_msg, _sender, sendResponse) => {
  // User opened the popup / acknowledged — allow queries again after /sorry.
  await setState({
    captchaNeedsUser: false,
    captchaBlockedUntil: 0,
    captchaStrikes: 0,
  });
  SW.backoffUntil = 0;
  sendResponse({ ok: true });
};

const handleExtractResultMsg = async (msg, _sender, sendResponse) => {
  const state = await getState();
  if (!state.autoSave && !msg.force) {
    sendResponse({ ignored: true });
    return;
  }
  sendResponse(await ingestTurns(msg));
};

const handleRemoteEventMsg = (_msg, _sender, sendResponse) => {
  // handled via temporary listener during command; also accept orphaned
  sendResponse({ ok: true });
};

const handleGetStateMsg = async (_msg, _sender, sendResponse) => {
  await reconcileDocs();
  sendResponse(await getState());
};

const dropDebuggerSessionsIfIdle = async () => {
  // Turning trusted input off: drop debugger sessions unless a command is mid-flight
  // (TYPE/PASTE still need CDP; detaching mid-command breaks compose).
  if (SW.isBusy()) return;
  for (const tabId of [...debuggerSessions]) {
    await debuggerDetach(tabId);
  }
};

const handleSetSettingsMsg = async (msg, _sender, sendResponse) => {
  const patch = {};
  if (typeof msg.kbUrl === "string") patch.kbUrl = msg.kbUrl;
  if (typeof msg.autoSave === "boolean") patch.autoSave = msg.autoSave;
  if (typeof msg.trustedInput === "boolean") patch.trustedInput = msg.trustedInput;
  await setState(patch);
  if (patch.trustedInput === false) await dropDebuggerSessionsIfIdle();
  sendResponse(await getState());
};

const handlePushActiveTabMsg = async (_msg, _sender, sendResponse) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url?.includes("gemini.google.com/app")) {
    sendResponse({ ok: false, error: "Open a gemini.google.com/app tab" });
    return;
  }
  try {
    await chrome.tabs.sendMessage(tab.id, { type: MsgType.PUSH_NOW });
    sendResponse({ ok: true });
  } catch (e) {
    sendResponse({ ok: false, error: String(e) });
  }
};

const handleRunSweepMsg = (_msg, _sender, sendResponse) => {
  weeklySweep();
  sendResponse({ ok: true });
};

const SW_MSG_HANDLERS = {
  [MsgType.TRUSTED_INPUT]: handleTrustedInputMsg,
  [MsgType.FOCUS_TAB]: handleFocusTabMsg,
  [MsgType.CLEAR_CAPTCHA_GATE]: handleClearCaptchaGateMsg,
  [MsgType.EXTRACT_RESULT]: handleExtractResultMsg,
  [MsgType.REMOTE_EVENT]: handleRemoteEventMsg,
  [MsgType.GET_STATE]: handleGetStateMsg,
  [MsgType.SET_SETTINGS]: handleSetSettingsMsg,
  [MsgType.PUSH_ACTIVE_TAB]: handlePushActiveTabMsg,
  [MsgType.RUN_SWEEP]: handleRunSweepMsg,
};

const handleSwMessage = async (msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;
  const handler = SW_MSG_HANDLERS[msg.type];
  if (handler) await handler(msg, sender, sendResponse);
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleSwMessage(msg, sender, sendResponse);
  return true;
});

ensureAlarm();
ensureBrowserId().then(async (browserId) => {
  log("service worker awake browser_id=", browserId.slice(0, 8));
  await registerOrHeartbeat();
  pollLoop();
});
