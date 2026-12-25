/**
 * Wire-protocol string variants (keep in sync with knowledge_base.ext_protocol).
 */
const freeze = (o) => Object.freeze(o);

/**
 * Sample ~N(mean, sigma), round, clamp to [lo, hi].
 * Also accepts a preset: sampleGauss({ mean, sigma, lo, hi }).
 */
const sampleGauss = (meanOrCfg, sigma, lo, hi) => {
  if (meanOrCfg && typeof meanOrCfg === "object") {
    const c = meanOrCfg;
    return sampleGauss(c.mean, c.sigma, c.lo, c.hi);
  }
  const mean = meanOrCfg;
  // Box-Muller: clamp away from 0 so Math.log(u) never -Inf / NaN.
  const eps = Number.EPSILON;
  const u = Math.max(eps, Math.random());
  const v = Math.max(eps, Math.random());
  const z = Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
  const val = mean + z * sigma;
  return Math.max(lo, Math.min(hi, Math.round(val)));
};

/** Frozen { mean, sigma, lo, hi } presets for sampleGauss(preset). */
const gaussCfg = (mean, sigma, lo, hi) => freeze({ mean, sigma, lo, hi });

const Gauss = freeze({
  betweenActions: gaussCfg(450, 120, 200, 800),
  poll: gaussCfg(300, 80, 120, 600),
  pickerSettle: gaussCfg(220, 50, 120, 400),
  menuPoll: gaussCfg(200, 40, 100, 350),
  effortSettle: gaussCfg(160, 40, 80, 280),
});

const TurnRole = freeze({
  USER: "user",
  GEMINI: "gemini",
  MODEL: "model",
});

const CommandKind = freeze({
  QUERY: "query",
  SEARCH: "search",
  LIST_MODELS: "list-models",
  PAGE_HTML: "page-html",
});

const Capability = freeze({
  QUERY: "query",
  SEARCH: "search",
  LIST_MODELS: "list-models",
  PAGE_HTML: "page-html",
});

const CAPABILITIES = freeze([
  Capability.QUERY,
  Capability.SEARCH,
  Capability.LIST_MODELS,
  Capability.PAGE_HTML,
]);

const TrustedAction = freeze({
  DETACH: "detach",
  CLICK: "click",
  MOVE: "move",
  TYPE: "type",
  PASTE: "paste",
  KEY: "key",
  WHEEL: "wheel",
});

const EventType = freeze({
  RUNNING: "running",
  CLAIMED: "claimed",
  TAB_OPENED: "tab_opened",
  SUBMITTED: "submitted",
  TURN: "turn",
  DELTA: "delta",
  MODEL_SELECTED: "model_selected",
  MODEL_CHANGED: "model_changed",
  DONE: "done",
  ERROR: "error",
  TIMEOUT: "timeout",
  CANCELLED: "cancelled",
});

/** Payload `phase` on MODEL_SELECTED keepalive / progress events. */
const ModelSelectPhase = freeze({
  OPENING: "opening",
  SCRAPE: "scrape",
  PROBE: "probe",
  PROBE_DONE: "probe_done",
  RESTORE_MODEL: "restore_model",
});

const Effort = freeze({
  LOW: "low",
  MEDIUM: "medium",
  HIGH: "high",
  FAST: "fast",
});

const EFFORT_VALUES = freeze([Effort.LOW, Effort.MEDIUM, Effort.HIGH, Effort.FAST]);

const SearchSource = freeze({
  CACHE: "cache",
  GEMINI_LIVE: "gemini-live",
});

const ExtractSource = freeze({
  DOM: "dom",
  RPC: "rpc",
});

const MsgType = freeze({
  TRUSTED_INPUT: "kb_trusted_input",
  FOCUS_TAB: "kb_focus_tab",
  PING: "kb_ping",
  FAIL_DIAG: "kb_fail_diag",
  REMOTE: "kb_remote",
  REMOTE_EVENT: "kb_remote_event",
  REMOTE_CANCEL: "kb_remote_cancel",
  EXTRACT_RESULT: "gemini_extract_result",
  PUSH_NOW: "gemini_push_now",
  GET_STATE: "get_state",
  SET_SETTINGS: "set_settings",
  CLEAR_CAPTCHA_GATE: "clear_captcha_gate",
  PUSH_ACTIVE_TAB: "push_active_tab",
  RUN_SWEEP: "run_sweep",
});

const CommandStatus = freeze({
  PENDING: "pending",
  CLAIMED: "claimed",
  RUNNING: "running",
  DONE: "done",
  ERROR: "error",
  TIMEOUT: "timeout",
  CANCELLED: "cancelled",
});

export {
  sampleGauss,
  Gauss,
  TurnRole,
  CommandKind,
  Capability,
  CAPABILITIES,
  TrustedAction,
  EventType,
  ModelSelectPhase,
  CommandStatus,
  Effort,
  EFFORT_VALUES,
  SearchSource,
  ExtractSource,
  MsgType,
};
