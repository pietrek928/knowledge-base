/**
 * Page-lifetime content-script state. Sole owner of globalThis.__KB_CS_STATE
 * and related page globals — callers use helpers only.
 */

const CS_KEY = "__KB_CS_STATE";
const CURSOR_KEY = "__KB_CURSOR__";
const BUILD_META_KEY = "__KB_BUILD_META__";
const HASH_ACTIVE_KEY = "__KB_CONTENT_HASH_ACTIVE";
const LISTENER_KEY = "__KB_CONTENT_LISTENER";
const THROW_ABORT_KEY = "__kbThrowIfRemoteAborted";

/**
 * Single source of truth: always create/migrate and return globalThis[CS_KEY].
 * Never fall back to a detached module-local bag.
 */
const cs = () => {
  const created = {
    generation: 0,
    remoteAborted: false,
    remoteAbortController: null,
    remoteActive: false,
    remoteCommandId: null,
    extracting: false,
    batchexecuteReqId: 100000 + Math.floor(Math.random() * 9000),
    debounceTimer: null,
    lastAttemptAt: 0,
    lastScheduledCid: null,
  };
  const existing = globalThis[CS_KEY];
  if (!existing) {
    globalThis[CS_KEY] = created;
    return created;
  }
  for (const key of Object.keys(created)) {
    if (!Object.prototype.hasOwnProperty.call(existing, key)) {
      existing[key] = created[key];
    }
  }
  return existing;
};

export const buildContentHash = () =>
  (typeof globalThis !== "undefined" && globalThis[BUILD_META_KEY]?.contentHash) || "";

export const isRemoteAborted = () => !!cs().remoteAborted;

/** AbortSignal for the active remote command (pollUntil / abortableSleep). */
export const getRemoteAbortSignal = () => cs().remoteAbortController?.signal || null;

/**
 * Start a fresh AbortController for this REMOTE command.
 * Aborts any prior controller so leftover polls stop.
 */
export const beginRemoteAbortScope = () => {
  const b = cs();
  if (b.remoteAbortController) {
    try {
      b.remoteAbortController.abort();
    } catch {
      /* ignore */
    }
  }
  b.remoteAbortController = new AbortController();
  b.remoteAborted = false;
  return b.remoteAbortController.signal;
};

/** Drop the controller after the command finishes (does not set remoteAborted). */
export const endRemoteAbortScope = () => {
  cs().remoteAbortController = null;
};

export const setRemoteAborted = (v) => {
  const b = cs();
  b.remoteAborted = !!v;
  if (v && b.remoteAbortController) {
    try {
      b.remoteAbortController.abort();
    } catch {
      /* ignore */
    }
  }
};
export const throwIfRemoteAborted = () => {
  if (!isRemoteAborted() && !getRemoteAbortSignal()?.aborted) return;
  throw Object.assign(new Error("command cancelled"), { cancelled: true });
};

/** Rebind the abort hook used across reinjected worlds / models. */
export const bindThrowIfRemoteAborted = () => {
  globalThis[THROW_ABORT_KEY] = throwIfRemoteAborted;
};

export const getRemoteCommandId = () => cs().remoteCommandId || null;
export const setRemoteCommandId = (id) => {
  cs().remoteCommandId = id || null;
};
export const clearRemoteCommandIdIf = (id) => {
  if (cs().remoteCommandId === id) cs().remoteCommandId = null;
};

export const isRemoteActive = () => !!cs().remoteActive;
export const setRemoteActive = (v) => {
  cs().remoteActive = !!v;
};

export const generation = () => cs().generation;
export const bumpGeneration = () => {
  cs().generation += 1;
};

export const isExtracting = () => !!cs().extracting;
export const setExtracting = (v) => {
  cs().extracting = !!v;
};

export const lastAttemptAt = () => cs().lastAttemptAt;
export const setLastAttemptAt = (t) => {
  cs().lastAttemptAt = t;
};

export const nextBatchexecuteReqId = () => {
  const b = cs();
  const reqId = b.batchexecuteReqId;
  b.batchexecuteReqId += 100000;
  return reqId;
};

export const clearExtractDebounce = () => {
  const b = cs();
  if (b.debounceTimer) clearTimeout(b.debounceTimer);
  b.debounceTimer = null;
};
export const setExtractDebounce = (timer) => {
  clearExtractDebounce();
  cs().debounceTimer = timer;
};

export const lastScheduledCid = () => cs().lastScheduledCid;
export const setLastScheduledCid = (id) => {
  cs().lastScheduledCid = id;
};

export const contentHashActive = () => globalThis[HASH_ACTIVE_KEY] || "";
export const setContentHashActive = (hash) => {
  globalThis[HASH_ACTIVE_KEY] = hash || "";
};
export const clearContentHashActiveIf = (hash) => {
  if (globalThis[HASH_ACTIVE_KEY] === hash) globalThis[HASH_ACTIVE_KEY] = "";
};

export const contentListener = () => globalThis[LISTENER_KEY] || null;
export const setContentListener = (fn) => {
  globalThis[LISTENER_KEY] = fn || null;
};

/** Persist cursor across human actions (avoid teleporting each click). */
export const pageCursor = () => {
  if (!globalThis[CURSOR_KEY]) {
    globalThis[CURSOR_KEY] = {
      x: window.innerWidth * 0.5,
      y: window.innerHeight * 0.5,
    };
  }
  return globalThis[CURSOR_KEY];
};
