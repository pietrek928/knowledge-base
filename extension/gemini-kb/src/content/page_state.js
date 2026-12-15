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

/** Create or adopt the page bag once per module load (migrate missing fields). */
const initCs = () => {
  const created = {
    generation: 0,
    remoteAborted: false,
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

const bag = initCs();
const cs = () => globalThis[CS_KEY] || bag;

export const buildContentHash = () =>
  (typeof globalThis !== "undefined" && globalThis[BUILD_META_KEY]?.contentHash) || "";

export const isRemoteAborted = () => !!cs().remoteAborted;
export const setRemoteAborted = (v) => {
  cs().remoteAborted = !!v;
};
export const throwIfRemoteAborted = () => {
  if (!isRemoteAborted()) return;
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
