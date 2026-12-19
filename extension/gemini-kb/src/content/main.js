/**
 * Gemini page content script: extract full thread via hNvQHb → structured turns.
 * No markdown formatting — server owns format/fingerprint.
 */
import {
  CommandKind,
  EventType,
  Effort,
  ExtractSource,
  ModelSelectPhase,
  MsgType,
  SearchSource,
  TrustedAction,
  TurnRole,
  sampleGauss,
} from "../shared/constants.js";
import { pollUntil } from "../shared/poll.js";
import * as H from "../human/index.js";
import * as Models from "../models/index.js";
import * as Page from "./page_state.js";

// Bumped with manifest; background reloads the tab when this mismatches.
const EXT_BUILD =
  (typeof chrome !== "undefined" && chrome.runtime?.getManifest?.()?.version) || "0.3.18";
const CONTENT_HASH = Page.buildContentHash();

const PAGE_SIZE = 10;
const MAX_RPC_PAGES = 8;
const gSleep = (mean, sigma, min, max) => H.sleep(sampleGauss(mean, sigma, min, max));

// Always rebind — models (and reinjected worlds) call the page-state abort hook.
Page.bindThrowIfRemoteAborted();

const conversationIdFromUrl = (href = location.href) => {
  const m = String(href).match(/\/app\/([a-f0-9]+)(?:[/?#]|$)/i);
  return m ? m[1].toLowerCase() : null;
};

const findAtToken = () => {
  const html = document.documentElement.innerHTML;
  const patterns = [
    /"SNlM0e"\s*:\s*"([^"]+)"/,
    /\bat=([^&\s"']+)/,
    /"at"\s*:\s*"([^"]+)"/,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m && m[1] && m[1].includes(":")) return m[1];
  }
  // WIZ data blobs sometimes use unicode escapes
  const m2 = html.match(/SNlM0e\\u003d([^\\"]+)/);
  if (m2) {
    try {
      return decodeURIComponent(m2[1].replace(/\\u003d/g, "="));
    } catch {
      return m2[1];
    }
  }
  return null;
};

const findRuntimeParams = () => {
  const html = document.documentElement.innerHTML;
  const at = findAtToken();
  const sid =
    html.match(/"FdrFJe"\s*:\s*"(-?\d+)"/)?.[1] ||
    html.match(/FdrFJe\\u003d(-?\d+)/)?.[1] ||
    null;
  const bl =
    html.match(/"cfb2h"\s*:\s*"([^"]+)"/)?.[1] ||
    html.match(/cfb2h\\u003d([^\\"]+)/)?.[1] ||
    null;
  const hl = (document.documentElement.lang || "en").slice(0, 2) || "en";
  return { at, sid, bl, hl };
};

const stripWidgets = (text) => {
  if (!text) return "";
  let s = String(text);
  s = s.replace(/<FinanceWidget[\s\S]*?<\/FinanceWidget>/gi, "");
  s = s.replace(/<GenerateWidget[\s\S]*?<\/GenerateWidget>/gi, "");
  s = s.replace(/<ElicitationsGroup[\s\S]*?<\/ElicitationsGroup>/gi, "");
  s = s.replace(/<FollowUps?[\s\S]*?\/>/gi, "");
  s = s.replace(/<FollowUps?[\s\S]*?<\/FollowUps?>/gi, "");
  // Drop mega HTML documents embedded in answers
  if (s.includes("<!DOCTYPE html") || s.includes("<html")) {
    const md = s.match(/```[\s\S]*?```/);
    if (md && md[0].length < 50000) return md[0];
    s = s.replace(/<!DOCTYPE html[\s\S]*$/i, "").replace(/<html[\s\S]*$/i, "");
  }
  return s.trim();
};

const preferFinalAnswer = (text) => {
  const cleaned = stripWidgets(text);
  // Drop leading English "thinking" sections when a later substantial block exists
  const parts = cleaned.split(/\n{2,}/);
  if (parts.length > 3 && /^(\*\*)?(Defining|Initiating|Reviewing|Processing)/i.test(parts[0])) {
    const later = parts.slice(Math.floor(parts.length / 2)).join("\n\n").trim();
    if (later.length > 80) return later;
  }
  return cleaned;
};

const tsvToMarkdown = (text) => {
  const lines = text.split(/\n/).map((l) => l.trimEnd()).filter((l) => l.length);
  if (lines.length < 2) return null;
  if (!lines.every((l) => l.includes("\t"))) return null;
  const rows = lines.map((l) => l.split("\t").map((c) => c.trim()));
  const width = Math.max(...rows.map((r) => r.length));
  if (width < 2) return null;
  const norm = rows.map((r) => {
    const x = r.slice();
    while (x.length < width) x.push("");
    return x;
  });
  const head = norm[0];
  const sep = head.map(() => "---");
  return [head, sep, ...norm.slice(1)].map((r) => `| ${r.join(" | ")} |`).join("\n");
};

const looksLikeCodeBody = (s) =>
  /^(const|let|var|function|def|class|import|from|export|async|public|package)\b/m.test(s) ||
  /=>|{\s*$/m.test(s);

/** Strip Gemini UI chrome and normalize code/tables/images for LLMs. */
const cleanDomTurnText = (role, raw) => {
  let s = preferFinalAnswer(raw);
  if (!s) return "";

  // Leading role labels (EN + common variants).
  s = s.replace(/^(You said|You asked|Twój prompt|Twoje pytanie)\s*/i, "");
  s = s.replace(/^(Gemini said|Gemini replied|Model said|Odpowiedź Gemini)\s*/i, "");

  // Trailing action chrome often glued onto innerText.
  s = s.replace(
    /\n+(More options|Copy code|Copy|Regenerate|Show more|Show less|Export to Docs|Good response|Bad response|Listen|Edit|Share|Thumb up|Thumb down|Rate this response)\b[\s\S]*$/i,
    ""
  );
  s = s.replace(
    /\b(More options|Copy code|Copy prompt|Regenerate|Good response|Bad response)\b\s*$/gi,
    ""
  );

  // "truncated…\n\nfull prompt" or duplicated prompt → keep the fuller copy.
  const blocks = s
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);
  if (blocks.length >= 2) {
    const a = blocks[0];
    const b = blocks[1];
    const aStem = a.replace(/…|\.\.\./g, "").trim();
    if (a === b || b.startsWith(a) || a.startsWith(b) || (aStem && b.startsWith(aStem))) {
      s = a.length >= b.length ? a : b;
    } else if (role === "user" && blocks.length === 2 && a.length < 120 && b.includes(aStem || a)) {
      s = b;
    } else if (role === "gemini" || role === "model") {
      if (/^(gemini|model)\b/i.test(a) && b.length > a.length) s = blocks.slice(1).join("\n\n");
    }
  }

  s = s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!s) return "";

  // Image URL-only replies (common for generated images via RPC).
  if (
    (role === "gemini" || role === "model") &&
    /^https?:\/\/\S+$/i.test(s) &&
    /image|googleusercontent|ggpht|lh3\.google/i.test(s)
  ) {
    return `![generated image](${s})`;
  }

  // Tab-separated "tables" from DOM → markdown.
  if (role === "gemini" || role === "model") {
    const asTable = tsvToMarkdown(s);
    if (asTable) return asTable;
  }

  // Language header + code body without fences → fenced block.
  if ((role === "gemini" || role === "model") && !s.includes("```")) {
    const m = s.match(
      /^(JavaScript|TypeScript|Python|Java|Go|Rust|C\+\+|C|HTML|CSS|JSON|Bash|Shell|SQL)\s*\n([\s\S]+)$/i
    );
    if (m && looksLikeCodeBody(m[2])) {
      const lang = m[1].toLowerCase().replace("c++", "cpp").replace("shell", "bash");
      return `\`\`\`${lang}\n${m[2].replace(/\n+$/, "")}\n\`\`\``;
    }
    if (looksLikeCodeBody(s) && s.split("\n").length >= 1 && s.length < 4000) {
      return `\`\`\`\n${s}\n\`\`\``;
    }
  }

  return s;
};

const tableToMarkdown = (table) => {
  const rows = [...table.querySelectorAll("tr")].map((tr) =>
    [...tr.querySelectorAll("th,td")].map((c) => (c.innerText || "").replace(/\s+/g, " ").trim())
  );
  if (!rows.length) return "";
  const width = Math.max(...rows.map((r) => r.length));
  const norm = rows.map((r) => {
    const x = r.slice();
    while (x.length < width) x.push("");
    return x;
  });
  const head = norm[0];
  const sep = head.map(() => "---");
  const lines = [head, sep, ...norm.slice(1)].map((r) => `| ${r.join(" | ")} |`);
  return lines.join("\n");
};

/** Any non-empty img src / data-src (includes SVG). */
const isImgSrc = (src) => !!(src && String(src).trim());

/** All img nodes under (or equal to) node, document order. */
const collectImgEls = (node) => {
  const out = [];
  if (!node) return out;
  if (node.tagName?.toLowerCase?.() === "img") out.push(node);
  if (node.querySelectorAll) out.push(...node.querySelectorAll("img"));
  return out;
};

/** Best-effort: expand show-more near images so src/thumbnails are available. */
const expandShowMoreNearImages = (root) => {
  if (!root?.querySelectorAll) return;
  const buttons = [
    ...root.querySelectorAll(
      'button, [role="button"], a[aria-label], span[role="button"]'
    ),
  ];
  for (const btn of buttons) {
    const label = `${btn.getAttribute("aria-label") || ""} ${btn.textContent || ""}`.trim();
    if (!/show more|see more|expand|view (full|original)|full image/i.test(label)) continue;
    // Only click if an image is nearby in the same card subtree.
    const scope = btn.closest("user-query, model-response, message-content, .response-content") || root;
    if (!scope.querySelector("img")) continue;
    try {
      btn.click();
    } catch {
      /* ignore */
    }
  }
};

const enrichStructuredContent = (root) => {
  // Build LLM-friendly text for code / tables / images that innerText alone mangles.
  // Emit every <img> (including SVG src) and inline <svg>; do not collapse to largest.
  const parts = [];
  const seenImg = new Set();
  const pushImgMd = (img) => {
    if (!img) return;
    const alt = (img.getAttribute("alt") || "image").replace(/\s+/g, " ").trim();
    const src = img.getAttribute("src") || img.getAttribute("data-src") || "";
    if (src && isImgSrc(src)) {
      const key = `img:${src}`;
      if (seenImg.has(key)) return;
      seenImg.add(key);
      parts.push(`![${alt}](${src})`);
    } else if (alt && !/^(image|img)$/i.test(alt)) {
      parts.push(`[image: ${alt}]`);
    } else {
      parts.push("[image]");
    }
  };
  const pushInlineSvg = (el) => {
    if (!el) return;
    const alt = (
      el.getAttribute("aria-label") ||
      el.getAttribute("title") ||
      "svg"
    )
      .replace(/\s+/g, " ")
      .trim();
    const markup = String(el.outerHTML || "").trim();
    if (!markup) {
      parts.push(`[image: ${alt}]`);
      return;
    }
    const key = `svg:${markup.slice(0, 240)}`;
    if (seenImg.has(key)) return;
    seenImg.add(key);
    // data URL so ingest/markdown keep a real image reference (includes SVG).
    const dataUrl = `data:image/svg+xml;utf8,${encodeURIComponent(markup)}`;
    parts.push(`![${alt}](${dataUrl})`);
  };
  const walk = (node) => {
    if (!node || node.nodeType !== 1) return;
    const tag = node.tagName.toLowerCase();
    if (tag === "table") {
      const md = tableToMarkdown(node);
      if (md) parts.push(md);
      return; // don't descend into cells again
    }
    if (tag === "pre") {
      const code = (node.innerText || "").replace(/\n+$/, "");
      if (code) {
        const lang =
          (node.querySelector("code")?.className || "").match(/language-([\w+-]+)/i)?.[1] ||
          (node.className || "").match(/language-([\w+-]+)/i)?.[1] ||
          "";
        parts.push(lang ? `\`\`\`${lang}\n${code}\n\`\`\`` : `\`\`\`\n${code}\n\`\`\``);
      }
      return;
    }
    if (tag === "img") {
      pushImgMd(node);
      return;
    }
    if (tag === "svg") {
      pushInlineSvg(node);
      return;
    }
    // Generated-image / attachment containers: emit every img/svg inside, then stop.
    if (
      /image|generated|media|attachment|uploaded/i.test(node.getAttribute("data-test-id") || "") ||
      /image|generated|media|attachment|uploaded/i.test(node.className || "")
    ) {
      const imgs = collectImgEls(node);
      const svgs = [...(node.querySelectorAll?.("svg") || [])];
      if (imgs.length || svgs.length) {
        for (const img of imgs) pushImgMd(img);
        for (const svg of svgs) pushInlineSvg(svg);
        return;
      }
    }
    for (const child of node.children || []) walk(child);
  };
  expandShowMoreNearImages(root);
  walk(root);
  // Dedup while preserving order
  const seen = new Set();
  return parts.filter((p) => {
    if (seen.has(p)) return false;
    seen.add(p);
    return true;
  });
};

/** Merge structured enrich bits into plain turn text (images always for user+model). */
const mergeStructuredIntoText = (role, plain, structured) => {
  if (!structured.length) return plain;
  const imagesOnly = role === "user";
  const candidates = imagesOnly
    ? structured.filter(
        (p) => p.startsWith("![") || p === "[image]" || p.startsWith("[image:")
      )
    : structured;
  if (!candidates.length) return plain;
  const missing = candidates.filter((p) => {
    if (p.startsWith("![") || p === "[image]" || p.startsWith("[image:")) {
      // Keep markdown image even when alt text already appears in plain.
      const url = (p.match(/\(([^)]+)\)/) || [])[1];
      return url ? !plain.includes(url) : !plain.includes(p);
    }
    if (p.startsWith("```")) {
      const body = p.replace(/^```[\w+-]*\n?/, "").replace(/\n?```$/, "");
      return body && !plain.includes(body.slice(0, Math.min(80, body.length)));
    }
    if (p.includes("| ---")) return !plain.includes("|") || plain.split("\n").length < 3;
    return !plain.includes(p.slice(0, Math.min(60, p.length)));
  });
  if (!missing.length) {
    if (!imagesOnly && structured.some((p) => p.startsWith("```")) && !plain.includes("```")) {
      return [plain, ...structured.filter((p) => p.startsWith("```"))].filter(Boolean).join("\n\n");
    }
    return plain;
  }
  return [plain, ...missing].filter(Boolean).join("\n\n").trim();
};

const textFromTurnEl = (el, role) => {
  // Prefer content nodes over the whole card (avoids "You said" / toolbar labels).
  const sels =
    role === "user"
      ? [".query-text", "message-content", ".user-query-bubble", ".prompt-text"]
      : [
          "model-response-content",
          ".model-response-text",
          ".response-content",
          "message-content",
          ".markdown",
          ".response-container",
        ];
  let root = el;
  for (const sel of sels) {
    const node = el.querySelector(sel);
    if (node) {
      root = node;
      break;
    }
  }
  // Collapsed user bubbles line-clamp innerText; query-text-line nodes still hold the full prompt.
  let plain = "";
  if (role === "user") {
    const lines = [...el.querySelectorAll(".query-text-line")]
      .map((n) => (n.textContent || "").trim())
      .filter(Boolean);
    if (lines.length) {
      plain = cleanDomTurnText(role, lines.join("\n"));
    }
  }
  // Enrich from the full turn card so user attachment thumbnails outside .query-text are found.
  const enrichRoot = role === "user" ? el : root;
  const structured = enrichStructuredContent(enrichRoot);
  if (!plain) {
    plain = cleanDomTurnText(role, (root.innerText || "").trim());
  }
  return mergeStructuredIntoText(role, plain, structured);
};

const MD_IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)\)/g;

/** Extract markdown + DOM images from turns for the query result payload (all imgs + SVG). */
const collectTurnImages = (turns) => {
  const out = [];
  const seen = new Set();
  const push = (role, url, alt, turn_index) => {
    if (!url || !isImgSrc(url)) return;
    const key = `${turn_index}|${role}|${url}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ role, url, alt: alt || "", turn_index });
  };
  (turns || []).forEach((t, turn_index) => {
    const role = t.role || "gemini";
    const text = String(t.text || "");
    MD_IMAGE_RE.lastIndex = 0;
    let m;
    while ((m = MD_IMAGE_RE.exec(text))) {
      push(role, m[2], m[1], turn_index);
    }
  });
  // DOM fallback: every img + inline svg on the turn card.
  const nodes = document.querySelectorAll("user-query, model-response");
  nodes.forEach((el, turn_index) => {
    const tag = el.tagName.toLowerCase();
    const role = tag.includes("user") ? "user" : "gemini";
    for (const img of collectImgEls(el)) {
      const url = img.getAttribute("src") || img.getAttribute("data-src") || "";
      const alt = (img.getAttribute("alt") || "").replace(/\s+/g, " ").trim();
      push(role, url, alt, turn_index);
    }
    for (const svg of el.querySelectorAll("svg")) {
      const alt = (
        svg.getAttribute("aria-label") ||
        svg.getAttribute("title") ||
        "svg"
      )
        .replace(/\s+/g, " ")
        .trim();
      const markup = String(svg.outerHTML || "").trim();
      if (!markup) continue;
      push(role, `data:image/svg+xml;utf8,${encodeURIComponent(markup)}`, alt, turn_index);
    }
  });
  return out;
};

const walkCollectTurns = (node, out, seen) => {
  if (!Array.isArray(node)) return;
  // Turn shape: [[c,r], [c,r,rc], [[user],…], [[model…]], …, [sec,nanos]]
  if (
    node.length >= 4 &&
    Array.isArray(node[0]) &&
    typeof node[0][0] === "string" &&
    node[0][0].startsWith("c_") &&
    Array.isArray(node[2]) &&
    Array.isArray(node[2][0]) &&
    typeof node[2][0][0] === "string"
  ) {
    const idKey = JSON.stringify(node[0]);
    if (!seen.has(idKey)) {
      seen.add(idKey);
      const userText = preferFinalAnswer(node[2][0][0] || "");
      let modelText = "";
      const modelSlot = node[3];
      if (Array.isArray(modelSlot) && Array.isArray(modelSlot[0])) {
        const rcBlock = modelSlot[0][0];
        if (Array.isArray(rcBlock) && Array.isArray(rcBlock[1]) && typeof rcBlock[1][0] === "string") {
          modelText = preferFinalAnswer(rcBlock[1][0]);
        } else if (Array.isArray(rcBlock) && typeof rcBlock[1] === "string") {
          modelText = preferFinalAnswer(rcBlock[1]);
        }
      }
      let tsSec = null;
      let tsNanos = 0;
      for (let i = node.length - 1; i >= 0; i--) {
        const t = node[i];
        if (Array.isArray(t) && t.length >= 1 && typeof t[0] === "number" && t[0] > 1e9) {
          tsSec = t[0];
          tsNanos = typeof t[1] === "number" ? t[1] : 0;
          break;
        }
      }
      const replyId = Array.isArray(node[1]) ? node[1][1] || node[0][1] : node[0][1];
      if (userText) {
        out.push({
          role: "user",
          text: cleanDomTurnText("user", userText),
          ts_sec: tsSec,
          ts_nanos: tsNanos,
          _id: replyId || idKey,
        });
      }
      if (modelText) {
        out.push({
          role: "gemini",
          text: cleanDomTurnText("gemini", modelText),
          ts_sec: tsSec != null ? tsSec + 1 : null,
          ts_nanos: 0,
          _id: (replyId || idKey) + ":m",
        });
      }
    }
  }
  for (const child of node) {
    if (Array.isArray(child)) walkCollectTurns(child, out, seen);
  }
};

const extractContinuationToken = (parsedInner) => {
  // Walk for long base64-ish strings near the end of the payload
  const tokens = [];
  const walk = (n, depth) => {
    if (depth > 12) return;
    if (typeof n === "string") {
      if (
        (n.length > 80 && /[A-Za-z0-9+/=]{40,}/.test(n) && n.includes("==")) ||
        n.length > 120
      ) {
        if (/^[A-Za-z0-9+/=\-_]+$/.test(n.replace(/\\u003d/g, "="))) {
          tokens.push(n.replace(/\\u003d/g, "="));
        }
      }
      return;
    }
    if (Array.isArray(n)) {
      for (const c of n) walk(c, depth + 1);
    }
  }
  walk(parsedInner, 0);
  return tokens.length ? tokens[tokens.length - 1] : null;
};

const parseBatchexecute = (text) => {
  let body = text;
  if (body.startsWith(")]}'")) {
    body = body.replace(/^\)\]\}'\s*/, "");
  }
  const turns = [];
  const seen = new Set();
  let nextCursor = null;

  // Must be declared before the parse loop (const is not hoisted).
  const handleChunk = (chunk) => {
    if (!Array.isArray(chunk)) return;
    for (const row of chunk) {
      if (!Array.isArray(row)) continue;
      if (row[0] === "wrb.fr" && row[1] === "hNvQHb") {
        let inner = row[2];
        if (typeof inner === "string") {
          try {
            inner = JSON.parse(inner);
          } catch {
            continue;
          }
        }
        walkCollectTurns(inner, turns, seen);
        const tok = extractContinuationToken(inner);
        if (tok) nextCursor = tok;
      }
    }
  };

  // Length-delimited chunks: optional <len>\n<json>
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (/^\d+$/.test(line)) {
      // next line(s) are payload — join until parse works or next length
      let jsonStr = "";
      for (let j = i + 1; j < lines.length; j++) {
        if (/^\d+$/.test(lines[j].trim()) && jsonStr) break;
        jsonStr += (jsonStr ? "\n" : "") + lines[j];
        try {
          const chunk = JSON.parse(jsonStr);
          handleChunk(chunk);
          i = j;
          break;
        } catch {
          /* keep appending */
        }
      }
      continue;
    }
    try {
      handleChunk(JSON.parse(line));
    } catch {
      /* ignore */
    }
  }

  // API page is typically newest-first; reverse turn *pairs* so user/gemini order stays intact.
  const paired = [];
  for (let i = 0; i < turns.length; ) {
    const a = turns[i];
    const b = turns[i + 1];
    if (
      a &&
      a.role === "user" &&
      b &&
      (b.role === "gemini" || b.role === "model")
    ) {
      paired.push([a, b]);
      i += 2;
    } else {
      paired.push([a]);
      i += 1;
    }
  }
  paired.reverse();
  return { turns: paired.flat(), nextCursor };
};

const fetchPage = async (conversationId, cursor, runtime) => {
  const cId = conversationId.startsWith("c_") ? conversationId : `c_${conversationId}`;
  const args = [cId, PAGE_SIZE, cursor, 1, [1], [4], null, 1];
  const inner = JSON.stringify(args);
  // "generic" is what the real web client also uses in f.req; keep it but send real sid/bl/_reqid.
  const freq = JSON.stringify([[["hNvQHb", inner, null, "generic"]]]);
  const reqId = Page.nextBatchexecuteReqId();
  const params = new URLSearchParams({
    rpcids: "hNvQHb",
    "source-path": `/app/${conversationId.replace(/^c_/, "")}`,
    rt: "c",
    _reqid: String(reqId),
    hl: runtime.hl || "en",
  });
  if (runtime.sid) params.set("f.sid", runtime.sid);
  if (runtime.bl) params.set("bl", runtime.bl);
  const body = new URLSearchParams({ "f.req": freq });
  if (runtime.at) body.set("at", runtime.at);
  const res = await fetch(
    `https://gemini.google.com/_/BardChatUi/data/batchexecute?${params}`,
    {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
        "x-same-domain": "1",
      },
      body,
    }
  );
  if (!res.ok) throw new Error(`batchexecute HTTP ${res.status}`);
  // Seconds between pages — never hammer the private RPC.
  await gSleep(2200, 500, 1200, 4000);
  return parseBatchexecute(await res.text());
};

const extractFullThread = async (conversationId) => {
  const runtime = findRuntimeParams();
  if (!runtime.at) throw new Error("CSRF at token not found on page");
  const all = [];
  const seenIds = new Set();
  let cursor = null;
  let prevCursor = null;
  for (let page = 0; page < MAX_RPC_PAGES; page++) {
    const { turns, nextCursor } = await fetchPage(conversationId, cursor, runtime);
    let newCount = 0;
    for (const t of turns) {
      const id = t._id || `${t.role}:${t.text.slice(0, 40)}:${t.ts_sec}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      const { _id, ...clean } = t;
      all.push(clean);
      newCount++;
    }
    if (!nextCursor || nextCursor === prevCursor || newCount === 0) {
      return { turns: all, complete: true };
    }
    prevCursor = cursor;
    cursor = nextCursor;
  }
  return { turns: all, complete: false };
};

const pageTitle = () => {
  const t = (document.title || "").replace(/\s*[—|-]\s*Gemini.*$/i, "").trim();
  return t || "Gemini conversation";
};

const runExtractAndSend = async ({ force = false } = {}) => {
  const id = conversationIdFromUrl();
  if (!id) return;
  if (Page.isExtracting() || Page.isRemoteActive()) return;
  const now = Date.now();
  if (!force && now - Page.lastAttemptAt() < sampleGauss(60_000, 12_000, 40_000, 95_000)) return;
  Page.setLastAttemptAt(now);
  Page.setExtracting(true);
  try {
    const { turns, complete } = await extractFullThread(id);
    chrome.runtime.sendMessage({
      type: MsgType.EXTRACT_RESULT,
      conversationId: id,
      title: pageTitle(),
      appUrl: `https://gemini.google.com/app/${id}`,
      turns,
      complete,
      force,
    });
  } catch (err) {
    chrome.runtime.sendMessage({
      type: MsgType.EXTRACT_RESULT,
      conversationId: id,
      title: pageTitle(),
      appUrl: `https://gemini.google.com/app/${id}`,
      turns: [],
      complete: false,
      force,
      error: String(err?.message ?? err),
    });
  } finally {
    Page.setExtracting(false);
  }
};

const scheduleExtract = () => {
  const id = conversationIdFromUrl();
  if (!id) return;
  Page.setExtractDebounce(
    setTimeout(
      () => runExtractAndSend({ force: false }),
      sampleGauss(4200, 900, 2200, 7500)
    )
  );
};

const detectAccount = () => {
  const sels = [
    'a[aria-label*="@" i]',
    'img[alt*="@" i]',
    '[data-email]',
    'a[href*="AccountChooser"]',
    'button[aria-label*="Google Account" i]',
  ];
  for (const s of sels) {
    const el = document.querySelector(s);
    if (!el) continue;
    const raw =
      el.getAttribute("data-email") ||
      el.getAttribute("aria-label") ||
      el.getAttribute("alt") ||
      el.textContent ||
      "";
    const m = String(raw).match(/[\w.+-]+@[\w.-]+\.\w+/);
    if (m) return m[0];
    if (raw && raw.length < 80) return raw.trim();
  }
  return null;
};

const findComposer = () => {
  const sels = [
    'div[contenteditable="true"][aria-label*="prompt" i]',
    'div[contenteditable="true"][aria-label*="Enter" i]',
    'rich-textarea div[contenteditable="true"]',
    'div[contenteditable="true"]',
    "textarea",
  ];
  for (const s of sels) {
    const el = document.querySelector(s);
    if (el) return el;
  }
  return null;
};

/** Composer shell that often hosts attachment chips outside the contenteditable. */
const findComposerShell = (composer) => {
  if (!composer) return null;
  // Prefer .input-area / with-file-preview (chips live there). Do not stop at
  // text-input-field_textarea-inner / rich-textarea — those omit the chip strip.
  return (
    composer.closest(
      '.input-area, [class*="input-area-container" i], [class*="with-file-preview" i], form, [class*="composer" i], [class*="prompt" i]'
    ) ||
    composer.closest('.text-input-field, [class*="text-input-field" i], .input-area') ||
    composer.closest("rich-textarea") ||
    composer.parentElement
  );
};

const CHIP_SCOPE_SEL =
  "gem-media-attachment, uploader-file-preview, uploader-file-preview-container, .file-preview-chip";

/**
 * Ancestors worth scanning for attachment chips (not full main/body).
 * Walk up until an ancestor already contains chip nodes, else .input-area.
 */
const attachmentScanScopes = (composer) => {
  if (!composer) return [];
  const scopes = [];
  let node = composer;
  for (let i = 0; i < 14 && node && node !== document.documentElement; i++) {
    scopes.push(node);
    try {
      if (node.querySelector?.(CHIP_SCOPE_SEL)) {
        return scopes;
      }
    } catch {
      /* ignore */
    }
    const cls = String(node.className || "");
    if (/(?:^|\s)input-area(?:\s|$)/.test(cls) || /input-area-container/i.test(cls)) {
      return scopes;
    }
    node = node.parentElement;
  }
  const shell = findComposerShell(composer);
  if (shell && !scopes.includes(shell)) scopes.push(shell);
  return scopes;
};

const countComposerAttachments = (composer) => {
  // One chip == one uploader-file-preview under .input-area / with-file-preview.
  // Do not count nested gem-media-attachment / Remove / container wrappers.
  const scopes = attachmentScanScopes(composer);
  if (!scopes.length) return 0;
  const seen = new Set();
  let n = 0;
  for (const scope of scopes) {
    let nodes;
    try {
      nodes = scope.querySelectorAll("uploader-file-preview");
    } catch {
      continue;
    }
    for (const el of nodes) {
      if (!el || seen.has(el)) continue;
      let nested = false;
      for (const s of seen) {
        if (s.contains?.(el) || el.contains?.(s)) {
          nested = true;
          break;
        }
      }
      if (nested) continue;
      seen.add(el);
      n += 1;
    }
  }
  return n;
};

/**
 * Wait until Gemini shows an attachment chip/preview after image paste.
 * @param {Element} composer
 * @param {{ minCount?: number, baseline?: number }} opts
 */
const waitForComposerAttachment = async (composer, opts = {}) => {
  const minCount = Math.max(1, Number(opts.minCount) || 1);
  const baseline = Math.max(0, Number(opts.baseline) || 0);
  const want = baseline + minCount;
  const ok = await pollUntil({
    signal: Page.getRemoteAbortSignal(),
    deadlineMs: 12_000,
    mean: 450,
    sigma: 120,
    lo: 200,
    hi: 850,
    sample: () => {
      Page.throwIfRemoteAborted();
      return countComposerAttachments(composer) >= want ? true : null;
    },
  });
  if (ok) return true;
  const have = countComposerAttachments(composer);
  throw Object.assign(
    new Error(
      `composer attachment chip missing after image paste ` +
        `(have ${have}, want >= ${want}, baseline ${baseline})`
    ),
    { attachmentMissing: true, have, want, baseline }
  );
};

/** One OS steal per image bag — visibility preflight and/or stall retry. */
const stealComposerFocusOnce = async (composer, bag) => {
  if (bag.stole) return;
  bag.stole = true;
  await H.focusTab({ stealOsFocus: true });
  try {
    composer?.focus?.();
  } catch {
    /* ignore */
  }
  await gSleep(400, 100, 200, 800);
};

const pasteImageAndWaitForChip = async (composer, img, attachOpts) => {
  await H.humanPasteImage(composer, img);
  await waitForComposerAttachment(composer, attachOpts);
};

const pasteImagesIntoComposer = async (composer, images, params) => {
  const list = Array.isArray(images) ? images.filter(Boolean) : [];
  if (!list.length) return;
  const baseline = countComposerAttachments(composer);
  for (let i = 0; i < list.length; i++) {
    Page.throwIfRemoteAborted();
    const img = list[i];
    const bag = { stole: false };
    const attachOpts = { minCount: i + 1, baseline };
    // Hidden or unfocused tab: clipboard.write hangs — steal once before first paste.
    if (document.visibilityState !== "visible" || !document.hasFocus()) {
      await stealComposerFocusOnce(composer, bag);
    }
    try {
      await pasteImageAndWaitForChip(composer, img, attachOpts);
    } catch (err) {
      if (err?.cancelled || err?.aborted) throw err;
      const retryable =
        !!err?.attachmentMissing || !!err?.imagePasteFailed || !!err?.cdpTimeout;
      if (!retryable) {
        if (params?.debug) {
          throw Models.failWithDebug(
            String(err?.message ?? err),
            "image_paste_failed"
          );
        }
        throw err;
      }
      // Stall recovery: steal (if not already) + one more paste/wait.
      Page.throwIfRemoteAborted();
      await stealComposerFocusOnce(composer, bag);
      try {
        await pasteImageAndWaitForChip(composer, img, attachOpts);
      } catch (err2) {
        if (err2?.cancelled || err2?.aborted) throw err2;
        const reason = err2?.attachmentMissing
          ? "attachment_missing"
          : "image_paste_failed";
        if (params?.debug) {
          throw Models.failWithDebug(String(err2?.message ?? err2), reason);
        }
        throw err2;
      }
    }
    await gSleep(550, 150, 250, 1100);
  }
};

const sendButtonEnabled = (el) => {
  if (!el) return false;
  if (el.disabled) return false;
  if (el.getAttribute("aria-disabled") === "true") return false;
  if (el.classList?.contains?.("disabled")) return false;
  return true;
};

const isSendControlLabel = (t) => {
  const s = String(t || "").toLowerCase().replace(/\s+/g, " ").trim();
  if (!s) return false;
  // Avoid "Send feedback" / unrelated chrome.
  if (/feedback|share|download/.test(s)) return false;
  return /^(send|submit)\b/.test(s) || /\bsend message\b/.test(s);
};

/**
 * Find the composer Send control.
 * @param {Element|null} composer
 * @param {{ requireEnabled?: boolean }} [opts]
 */
const findSendButton = (composer = null, opts = {}) => {
  const requireEnabled = opts.requireEnabled !== false;
  const shell =
    findComposerShell(composer) ||
    composer?.closest?.("form, [class*='input-area' i], [class*='composer' i]") ||
    document.body;
  const sels = [
    'button[aria-label*="Send" i]',
    'button[aria-label*="Submit" i]',
    'button[data-test-id*="send" i]',
    '[role="button"][aria-label*="Send" i]',
    '[role="button"][aria-label*="Submit" i]',
  ];
  const candidates = [];
  for (const s of sels) {
    try {
      for (const el of shell.querySelectorAll(s)) candidates.push(el);
    } catch {
      /* ignore bad sel */
    }
  }
  for (const b of shell.querySelectorAll("button, [role='button']")) {
    const t = b.getAttribute("aria-label") || b.textContent || "";
    if (isSendControlLabel(t)) candidates.push(b);
  }
  for (const el of candidates) {
    if (requireEnabled ? sendButtonEnabled(el) : !!el) return el;
  }
  // Fallback: document-wide enabled Send (legacy).
  if (shell !== document.body) {
    for (const s of sels) {
      try {
        const el = document.querySelector(s);
        if (el && (!requireEnabled || sendButtonEnabled(el)) && isSendControlLabel(el.getAttribute("aria-label") || el.textContent || "Send")) {
          return el;
        }
      } catch {
        /* ignore */
      }
    }
  }
  return null;
};

/** Poll until Send is enabled (uploads/chips can leave it aria-disabled). */
const waitForSendEnabled = async (composer, params = {}) => {
  const hasImages = Array.isArray(params.images) && params.images.length > 0;
  const budget = hasImages
    ? sampleGauss(18_000, 3_000, 12_000, 25_000)
    : sampleGauss(8_000, 1_500, 5_000, 12_000);
  const t0 = Date.now();
  let stoleOnStall = false;
  const enabled = await pollUntil({
    signal: Page.getRemoteAbortSignal(),
    deadlineMs: budget,
    mean: 320,
    sigma: 80,
    lo: 160,
    hi: 560,
    onTick: async () => {
      Page.throwIfRemoteAborted();
      // Halfway with no enable → likely backgrounded; steal once then keep waiting.
      if (!stoleOnStall && Date.now() - t0 > budget * 0.45) {
        stoleOnStall = true;
        await H.focusTab({ stealOsFocus: true });
        try {
          composer?.focus?.();
        } catch {
          /* ignore */
        }
      }
    },
    sample: () => findSendButton(composer, { requireEnabled: true }),
  });
  if (enabled) return enabled;
  const disabled = findSendButton(composer, { requireEnabled: false });
  if (disabled && !sendButtonEnabled(disabled)) {
    throw Object.assign(new Error("send button stayed disabled"), {
      sendDisabled: true,
    });
  }
  return null;
};

const isGenerating = () => {
  const stop = document.querySelector(
    'button[aria-label*="Stop" i], button[aria-label*="stop generating" i]'
  );
  if (stop && !stop.disabled) return true;
  // Stop-primary: do not treat sticky Thoughts chrome ([class*=thinking|thought]) as live gen.
  if (
    document.querySelector(
      '[aria-label*="Generating" i], .generating, [data-generating]'
    )
  ) {
    return true;
  }
  // Pre-token thinking copy / Thoughts panel (English UI) — only while Stop copy is present.
  const probe = document.body?.innerText?.slice?.(-4000) || "";
  if (/\b(thinking|thoughts?|reasoning)\b/i.test(probe) && /stop generating/i.test(probe)) {
    return true;
  }
  return false;
};

const responseTextLen = () => {
  // Measure only the latest model-response (avoid trailing message-content freezing the length).
  const models = document.querySelectorAll("model-response");
  if (models.length) {
    const last = models[models.length - 1];
    const inner =
      last.querySelector("model-response-content, .response-container, .model-response-text, .response-content") ||
      last;
    return (inner.innerText || "").length;
  }
  const fallback = document.querySelectorAll(
    "model-response-content, .response-container, .model-response-text, .response-content"
  );
  if (fallback.length) {
    return (fallback[fallback.length - 1].innerText || "").length;
  }
  return 0;
};

const thinkingNodeHint = (el) => {
  if (!el || el.nodeType !== 1) return false;
  const tag = el.tagName || "";
  if (/^(SCRIPT|STYLE|BUTTON|SVG|PATH|INPUT|TEXTAREA)$/i.test(tag)) return false;
  const cls = typeof el.className === "string" ? el.className : "";
  const testId = el.getAttribute?.("data-test-id") || "";
  const aria = el.getAttribute?.("aria-label") || "";
  return /thought|thinking/i.test(`${tag} ${cls} ${testId} ${aria}`);
};

/** Length of the thoughts/thinking panel beside the latest answer (not the answer body). */
const thinkingTextLen = () => {
  const models = document.querySelectorAll("model-response");
  const host = models.length ? models[models.length - 1] : latestModelResponseEl();
  if (!host) return 0;
  const answer = host.querySelector?.(
    "model-response-content, .model-response-text, .response-content, message-content"
  );
  const pools = [];
  const parent = host.parentElement;
  if (parent) {
    for (const sib of parent.children) {
      if (sib !== host) pools.push(sib);
    }
  }
  const container = host.querySelector?.(".response-container") || host;
  for (const child of container.children || []) {
    if (answer && (child === answer || child.contains(answer))) continue;
    pools.push(child);
  }
  const found = [];
  const consider = (el) => {
    if (!el || el === answer || (answer && answer.contains(el))) return;
    if (thinkingNodeHint(el)) found.push(el);
  };
  for (const pool of pools) {
    consider(pool);
    if (pool.querySelectorAll) {
      for (const el of pool.querySelectorAll("*")) consider(el);
    }
  }
  const outer = found.filter((el) => !found.some((other) => other !== el && other.contains(el)));
  let n = 0;
  const seen = new Set();
  for (const el of outer) {
    if (seen.has(el)) continue;
    seen.add(el);
    n += (el.textContent || "").length;
  }
  return n;
};

const RESPONSE_INNER_SEL =
  "model-response-content, .response-container, .model-response-text, .response-content";

const latestModelResponseEl = () => {
  const models = document.querySelectorAll("model-response");
  if (models.length) return models[models.length - 1];
  const fallback = document.querySelectorAll(RESPONSE_INNER_SEL);
  if (fallback.length) return fallback[fallback.length - 1];
  return null;
};

const latestResponseTailEl = () => {
  const el = latestModelResponseEl();
  if (!el) return null;
  const blocks = el.querySelectorAll(
    `${RESPONSE_INNER_SEL}, p, li, pre, code, [class*="markdown" i]`
  );
  if (blocks.length) return blocks[blocks.length - 1];
  return el;
};

/** Viewport Y above sticky composer; below this the reply tail is considered off-screen. */
const composerSafeBottom = () => {
  const vh = window.innerHeight;
  const composer = findComposer();
  if (composer) {
    let box = composer.parentElement;
    while (box && box !== document.body) {
      const r = box.getBoundingClientRect();
      const midY = r.top + r.height / 2;
      const inBottomBand = midY >= vh * 0.55;
      const heightOk = r.height >= 48 && r.height <= vh * 0.45;
      if (inBottomBand && heightOk) return r.top - 24;
      box = box.parentElement;
    }
  }
  const tail = latestResponseTailEl();
  const root = H.resolveScrollRoot(tail || document.body);
  const rootBottom = root?.getBoundingClientRect?.()?.bottom;
  if (Number.isFinite(rootBottom) && rootBottom > 0) return rootBottom - 24;
  return vh * 0.85;
};

/** @returns {{ applied: boolean, topDelta: number }} */
const scrollReplyTailDuringStream = async () => {
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
  let applied = false;
  let topDelta = 0;
  for (let i = 0; i < 6; i++) {
    const tail = latestResponseTailEl();
    if (!tail) return { applied, topDelta };
    const safe = composerSafeBottom();
    const rect = tail.getBoundingClientRect();
    const delta = rect.bottom - safe;
    if (delta <= 40) return { applied, topDelta };
    const root = H.resolveScrollRoot(tail);
    const room = Math.max(0, root.scrollHeight - root.clientHeight - root.scrollTop);
    if (room < 8) return { applied, topDelta };
    const amount = Math.round(clamp(Math.min(delta, room), 1, 900));
    const before = root.scrollTop;
    await H.humanScrollInRoot(root, amount);
    const moved = root.scrollTop - before;
    if (Math.abs(moved) < 2) return { applied, topDelta };
    applied = true;
    topDelta += moved;
    await gSleep(140, 45, 70, 240);
  }
  return { applied, topDelta };
};

const readLastReplyHuman = async ({ reason } = {}) => {
  try {
    const el = latestModelResponseEl();
    if (!el) return;
    const vh = window.innerHeight;
    const rect = el.getBoundingClientRect();
    const safe = composerSafeBottom();

    if (reason === "mid_stream" || reason === "nudge") {
      return await scrollReplyTailDuringStream();
    }

    if (reason === "post_extract") {
      await H.betweenActions();
      if (rect.bottom > safe) {
        const delta = Math.round(sampleGauss(260, 70, 140, 420));
        await H.humanScrollInRoot(H.resolveScrollRoot(el), delta);
      }
      return;
    }

    // post_done (default)
    await H.betweenActions();
    await H.scrollIntoViewHuman(el);
    const after = el.getBoundingClientRect();
    if (after.height > vh * 0.7 && after.bottom > safe) {
      const delta = Math.round(sampleGauss(340, 90, 180, 520));
      await H.humanScrollInRoot(H.resolveScrollRoot(el), delta);
    }
    await gSleep(160, 45, 80, 300);
  } catch {
    /* soft-fail scroll */
  }
};

const generationProgressSignals = () => {
  const gen = isGenerating();
  const len = responseTextLen();
  const busy = !!document.querySelector(
    [
      '[aria-busy="true"]',
      "[data-is-streaming]",
      ".loading-indicator",
      ".partial-response",
      '[class*="streaming" i]',
      '[class*="generating" i]',
      // Sticky Thoughts chrome is not busy — keep streaming/progress only.
      '[class*="progress" i]',
      "mat-progress-spinner",
      '[role="progressbar"]',
    ].join(", ")
  );
  return { gen, len, busy, active: gen || busy, thinking_len: thinkingTextLen() };
};

const scrapeDomTurns = () => {
  const turns = [];
  const pairs = document.querySelectorAll("user-query, model-response");
  if (pairs.length) {
    for (const el of pairs) {
      const tag = el.tagName.toLowerCase();
      const role = tag.includes("user") ? "user" : "gemini";
      const text = textFromTurnEl(el, role);
      if (text) turns.push({ role, text, ts_sec: null, ts_nanos: 0 });
    }
    return turns;
  }
  // Fallback: message-content blocks alternating when custom elements missing
  const blocks = [...document.querySelectorAll("message-content, .query-text, .response-content")];
  for (const el of blocks) {
    const cls = `${el.className || ""} ${el.tagName}`.toLowerCase();
    const role = /query|user/.test(cls) ? "user" : "gemini";
    const text = cleanDomTurnText(role, (el.innerText || "").trim());
    if (!text || text.length < 2) continue;
    turns.push({ role, text, ts_sec: null, ts_nanos: 0 });
  }
  return turns;
};

const MIN_SUBSTANTIVE_RESPONSE = 200;
/** One-word / tiny smoke replies — fast quiet when Stop is gone. */
const TINY_RESPONSE = 40;

const createGenerationWaitState = (timeoutMs) => {
  const start = Date.now();
  const baselineLen = responseTextLen();
  const baselineModels = document.querySelectorAll("model-response").length;
  return {
    start,
    idleLimitMs: timeoutMs,
    hardLimitMs: timeoutMs,
    // Stop-lit substantive quiet stays 12–25s; tiny/mid !gen bodies use shorter budgets.
    quietLimitMs: Math.min(25_000, Math.max(12_000, Math.floor(timeoutMs * 0.2))),
    // Tiny finished replies (!gen, body < 40) — ~2–4s.
    shortQuietMs: sampleGauss(2800, 400, 2000, 4000),
    // Mid finished replies (!gen, 40..199) — pause room for multi-sentence streams.
    midQuietMs: sampleGauss(9000, 1200, 7000, 12_000),
    // Flat-answer nudge: first fire ~60s without len growth; then cooldown ~50s.
    nudgeAfterMs: sampleGauss(60_000, 4_000, 55_000, 70_000),
    nudgeCooldownMs: sampleGauss(52_000, 4_000, 45_000, 60_000),
    sawGen: false,
    baselineLen,
    baselineModels,
    peakLen: baselineLen,
    peakThinking: 0,
    stable: 0,
    lastLen: -1,
    lastThinking: -1,
    lastPollAt: start,
    lastPollGapMs: 0,
    slowPollStreak: 0,
    hiddenQuietFocused: false,
    hiddenOsStolen: false,
    lastScrollAt: 0,
    scrollCooldownMs: 0,
    lenAtLastScroll: -1,
    scrollFires: 0,
    lastScrollTop: 0,
    lastProgressAt: start,
    lastLenChangeAt: start,
    // Activity (Stop/thinking) vs answer progress — do NOT reset idle on activity alone.
    lastActivityAt: start,
    lastNudgeAt: 0,
    pendingNudge: null,
    minWaitMs: 2500,
    markProgress() {
      this.lastProgressAt = Date.now();
    },
    finish(extra = {}) {
      return {
        sawGen: this.sawGen,
        peakLen: this.peakLen,
        elapsed_ms: Date.now() - this.start,
        ...extra,
      };
    },
  };
};

/**
 * Quiet bail: substantive text, or no longer generating.
 * Tiny plateau while Stop is lit keeps waiting; sticky aria-busy alone must
 * not block a finished reply (gate on `gen`, not broad busy).
 * !gen budgets: tiny (<40) → shortQuietMs; mid (<200) → midQuietMs; else full.
 */
const shouldQuietBail = (state, bodyLen, { gen, active }, now, elapsed) => {
  if (!state.sawGen || elapsed < state.minWaitMs) return false;
  const silence = now - state.lastLenChangeAt;
  const tinyFinished = !gen && bodyLen > 0 && bodyLen < TINY_RESPONSE;
  const midFinished =
    !gen && bodyLen >= TINY_RESPONSE && bodyLen < MIN_SUBSTANTIVE_RESPONSE;
  const quietNeeded = tinyFinished
    ? state.shortQuietMs
    : midFinished
      ? state.midQuietMs
      : state.quietLimitMs;
  if (silence < quietNeeded) return false;
  if (!active) return true;
  if (bodyLen >= MIN_SUBSTANTIVE_RESPONSE) return true;
  // Finished reply + sticky busy but Stop gone → allow quiet exit.
  if (tinyFinished || midFinished) return true;
  // Near hard wall, accept a short plateau rather than cancel mid-wait.
  if (state.hardLimitMs - elapsed < 8000 && bodyLen > 0 && !gen) return true;
  return false;
};

const maybeScrollDuringGeneration = async (state, bodyLen, active) => {
  const now = Date.now();
  if (state.lenAtLastScroll >= 0 && bodyLen < state.lenAtLastScroll - 40) {
    state.lenAtLastScroll = bodyLen;
  }
  const tailEl = latestResponseTailEl();
  const tailGap = tailEl
    ? tailEl.getBoundingClientRect().bottom - composerSafeBottom()
    : 0;
  const tailBelow = !!tailEl && tailGap > 40;
  const grewSinceScroll =
    state.lenAtLastScroll < 0
      ? state.lastLen >= 0 && bodyLen - state.lastLen > 60
      : bodyLen - state.lenAtLastScroll >= 100;
  const pollSpike = state.lastLen >= 0 && bodyLen - state.lastLen > 60;
  if (tailBelow && (grewSinceScroll || pollSpike) && now - state.lastScrollAt >= state.scrollCooldownMs) {
    state.scrollCooldownMs = active
      ? sampleGauss(900, 200, 500, 1400)
      : sampleGauss(3000, 700, 2000, 4000);
    const scrollRes = await readLastReplyHuman({ reason: "mid_stream" });
    state.lastScrollAt = Date.now();
    state.lenAtLastScroll = bodyLen;
    if (scrollRes?.applied) {
      state.scrollFires += 1;
      state.lastScrollTop = Math.round(
        H.resolveScrollRoot(tailEl || document.body)?.scrollTop || 0
      );
    }
  }
  return { tailEl, tailGap };
};

const generationSettled = (state, bodyLen, active, elapsed) => {
  if (state.sawGen && !active) {
    if (state.lastLen >= 0 && Math.abs(bodyLen - state.lastLen) < 40) state.stable += 1;
    else state.stable = 0;
    if (state.stable >= 4 && elapsed >= state.minWaitMs) return "done";
  }
  if (!state.sawGen && !active && elapsed >= state.minWaitMs) {
    if (state.lastLen >= 0 && bodyLen > state.lastLen + 40) {
      state.sawGen = true;
      state.markProgress();
      state.stable = 0;
    } else if (
      // Prior-turn text must not look like a finished empty wait — only when
      // no new model-response and length never moved past the pre-submit baseline.
      state.lastLen >= 0 &&
      bodyLen <= state.baselineLen &&
      document.querySelectorAll("model-response").length <= state.baselineModels &&
      bodyLen > 80 &&
      Math.abs(bodyLen - state.lastLen) < 40
    ) {
      state.stable += 1;
      if (state.stable >= 8) return "empty";
    } else {
      state.stable = 0;
    }
  }
  return null;
};

const emitGenerationDelta = (
  onProgress,
  state,
  { gen, busy, bodyLen, thinkingLen, elapsed, now, tailEl, tailGap }
) => {
  if (typeof onProgress !== "function") return;
  try {
    const root = H.resolveScrollRoot(tailEl || document.body);
    const payload = {
      generating: !!(gen || busy),
      elapsed_ms: elapsed,
      response_len: bodyLen,
      thinking_len: thinkingLen || 0,
      // Answer progress only — Stop-lit thinking does not reset this.
      idle_ms: now - state.lastProgressAt,
      activity_ms: now - state.lastActivityAt,
      hard_left_ms: state.hardLimitMs - elapsed,
      tail_gap: Math.round(Math.max(-9999, Math.min(9999, tailGap))),
      scroll_fires: state.scrollFires,
      scroll_top: Math.round(root?.scrollTop || state.lastScrollTop || 0),
    };
    if (state.pendingNudge) {
      payload.nudge = true;
      payload.nudge_reason = state.pendingNudge.reason || "flat_answer";
      state.pendingNudge = null;
    }
    onProgress(payload);
  } catch {
    /* ignore */
  }
};

/**
 * After ~60s with no answer-length growth: human scrolls + wander.
 * Visible flat_answer does not steal OS focus. Hidden: one quiet tab activate,
 * then a single OS steal only if later poll gaps stay slower than ~2s.
 * Does not markProgress() — hard timeout still wins on a true hang.
 */
const maybeFlatAnswerNudge = async (state, bodyLen) => {
  const now = Date.now();
  if (
    state.hiddenQuietFocused &&
    !state.hiddenOsStolen &&
    document.visibilityState !== "visible" &&
    state.lastPollGapMs > 2000 &&
    state.slowPollStreak >= 2
  ) {
    state.hiddenOsStolen = true;
    try {
      await H.focusTab({ stealOsFocus: true });
    } catch {
      /* ignore */
    }
  }
  if (now - state.start < state.nudgeAfterMs) return false;
  if (now - state.lastLenChangeAt < state.nudgeAfterMs) return false;
  if (state.lastNudgeAt && now - state.lastNudgeAt < state.nudgeCooldownMs) return false;
  if (now - state.start >= state.hardLimitMs - 5_000) return false;

  state.lastNudgeAt = now;
  Page.throwIfRemoteAborted();

  const tail = latestResponseTailEl();
  const root = H.resolveScrollRoot(tail || document.body);
  try {
    await H.humanScrollNudge(root);
  } catch {
    /* ignore */
  }
  await gSleep(280, 80, 120, 480);

  let scrollApplied = false;
  try {
    const scrollRes = await readLastReplyHuman({ reason: "nudge" });
    if (scrollRes?.applied) {
      scrollApplied = true;
      state.scrollFires += 1;
      state.lastScrollAt = Date.now();
      state.lenAtLastScroll = bodyLen;
      state.lastScrollTop = Math.round(root?.scrollTop || 0);
    }
  } catch {
    /* ignore */
  }

  try {
    await H.wanderPointer();
  } catch {
    /* ignore */
  }

  const hidden = document.visibilityState !== "visible";
  state.pendingNudge = {
    reason: hidden ? "flat_answer_hidden" : "flat_answer",
    scroll_applied: scrollApplied,
  };
  // Quiet activate once when the nudge is flat_answer_hidden. Do not steal here.
  if (hidden && !state.hiddenQuietFocused) {
    state.hiddenQuietFocused = true;
    try {
      await H.focusTab({ stealOsFocus: false });
    } catch {
      /* ignore */
    }
  }
  return true;
};

const waitForGenerationEnd = async (timeoutMs, onProgress) => {
  const state = createGenerationWaitState(timeoutMs);
  const abortedExit = () => state.finish({ timedOut: true, aborted: true });

  try {
  while (true) {
    if (Page.isRemoteAborted()) return abortedExit();
    const now = Date.now();
    const pollGap = now - state.lastPollAt;
    state.lastPollAt = now;
    state.lastPollGapMs = pollGap;
    if (pollGap > 2000) state.slowPollStreak += 1;
    else state.slowPollStreak = 0;
    const elapsed = now - state.start;
    // Hard cap stays. Idle uses the same budget but only real growth resets it.
    if (elapsed >= state.hardLimitMs) break;
    if (now - state.lastProgressAt >= state.idleLimitMs) break;

    if (location.pathname.includes("/sorry")) {
      throw Object.assign(new Error("captcha /sorry page"), { captcha: true });
    }

    const {
      gen,
      len: bodyLen,
      busy,
      active,
      thinking_len: thinkingLen,
    } = generationProgressSignals();
    const modelCount = document.querySelectorAll("model-response").length;
    // New reply mounted or prior peak collapsed into a short body → re-arm quiet clocks.
    const newReplyMounted = modelCount > state.baselineModels;
    const shortCollapse =
      bodyLen > 0 &&
      bodyLen < MIN_SUBSTANTIVE_RESPONSE &&
      state.peakLen - bodyLen > 40;
    if (newReplyMounted || shortCollapse) {
      state.peakLen = bodyLen;
      state.markProgress();
      state.lastLenChangeAt = now;
      state.stable = 0;
      if (newReplyMounted) state.baselineModels = modelCount;
    } else if (bodyLen > state.peakLen) {
      state.peakLen = bodyLen;
    }
    if (thinkingLen > state.peakThinking) state.peakThinking = thinkingLen;
    if (active) {
      state.sawGen = true;
      state.stable = 0;
      state.lastActivityAt = now;
    }
    // lastLen <= 0 arms shortQuietMs when the first non-empty body appears ("pong").
    const bodyGrew =
      state.lastLen <= 0 ? bodyLen > 0 : bodyLen > state.lastLen + 15;
    const thinkGrew =
      state.lastThinking < 0 ? thinkingLen > 0 : thinkingLen > state.lastThinking + 15;
    // Growth only. A shrink (thoughts UI collapsing) must not reset idle.
    // Short finished bodies (!gen, body present): think-only growth must not
    // reset quiet/idle — Thoughts chrome animating after Stop is gone.
    const resetQuietOnThink = gen || bodyLen === 0;
    if (bodyGrew || (thinkGrew && resetQuietOnThink)) {
      state.markProgress();
      state.lastLenChangeAt = now;
      state.stable = 0;
    }

    if (shouldQuietBail(state, bodyLen, { gen, active }, now, elapsed)) {
      await gSleep(850, 180, 450, 1400);
      // Re-sample after confirm sleep — Stop may still be lit or body still growing.
      const confirm = generationProgressSignals();
      if (
        confirm.gen ||
        confirm.len > bodyLen + 15 ||
        (confirm.thinking_len || 0) > thinkingLen + 15
      ) {
        state.lastLen = confirm.len;
        state.lastThinking = confirm.thinking_len || 0;
        if (confirm.len > state.peakLen) state.peakLen = confirm.len;
        state.markProgress();
        state.lastLenChangeAt = Date.now();
        state.stable = 0;
        continue;
      }
      // Re-wait only when still active and Stop/gen may continue streaming.
      // Flat tiny finish (!gen, body < 40) skips the 2.5–7s pad.
      const flatShortFinish =
        !confirm.gen && confirm.len > 0 && confirm.len < TINY_RESPONSE;
      if (confirm.active && !flatShortFinish) {
        const peakAtQuiet = state.peakLen;
        const thinkAtQuiet = state.peakThinking;
        const reWaitUntil = Math.min(
          state.start + state.hardLimitMs,
          Date.now() + sampleGauss(4500, 800, 2500, 7000)
        );
        let grew = false;
        while (Date.now() < reWaitUntil) {
          if (Page.isRemoteAborted()) return abortedExit();
          const again = generationProgressSignals();
          const thinkAgain = again.thinking_len || 0;
          if (again.len > peakAtQuiet + 40 || thinkAgain > thinkAtQuiet + 40) {
            state.peakLen = Math.max(state.peakLen, again.len);
            state.peakThinking = Math.max(state.peakThinking, thinkAgain);
            state.lastLen = again.len;
            state.lastThinking = thinkAgain;
            state.markProgress();
            state.lastLenChangeAt = Date.now();
            grew = true;
            if (!again.active) {
              return state.finish({ quiet: true });
            }
            break;
          }
          if (!again.active) break;
          await H.sleep(H.sampleGauss(450, 100, 250, 800));
        }
        const after = generationProgressSignals();
        if (grew && after.active && Date.now() - state.start < state.hardLimitMs) {
          state.lastLen = after.len;
          state.lastThinking = after.thinking_len || 0;
          continue;
        }
        if (grew && !after.active) {
          return state.finish({ quiet: true });
        }
      }
      return state.finish({ timedOut: true, quiet: true });
    }

    const { tailEl, tailGap } = await maybeScrollDuringGeneration(state, bodyLen, active);
    const settled = generationSettled(state, bodyLen, active, elapsed);
    if (settled === "done") {
      if (state.peakLen < TINY_RESPONSE) {
        await gSleep(500, 120, 300, 900);
      } else {
        await gSleep(1600, 350, 900, 2800);
      }
      const afterDone = generationProgressSignals();
      if (afterDone.gen || afterDone.len > bodyLen + 15) {
        state.lastLen = afterDone.len;
        state.lastThinking = afterDone.thinking_len || 0;
        if (afterDone.len > state.peakLen) state.peakLen = afterDone.len;
        state.markProgress();
        state.lastLenChangeAt = Date.now();
        state.stable = 0;
        continue;
      }
      return state.finish();
    }
    if (settled === "empty") {
      await gSleep(850, 180, 450, 1400);
      return state.finish({ sawGen: false });
    }

    state.lastLen = bodyLen;
    state.lastThinking = thinkingLen;
    await maybeFlatAnswerNudge(state, bodyLen);
    if (elapsed > sampleGauss(2100, 400, 1200, 3500) && Math.random() < 0.12) {
      try {
        await H.wanderPointer();
      } catch {
        /* ignore */
      }
    }
    emitGenerationDelta(onProgress, state, {
      gen,
      busy,
      bodyLen,
      thinkingLen,
      elapsed,
      now: Date.now(),
      tailEl,
      tailGap,
    });
    await H.sleep(H.sampleGauss(450, 100, 250, 800));
  }
  } catch (err) {
    if (err?.captcha) throw err;
    if (err?.cancelled || err?.aborted || Page.isRemoteAborted()) return abortedExit();
    throw err;
  }
  await gSleep(850, 180, 450, 1400);
  return state.finish({ timedOut: true });
};

const normalizePromptNeedle = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();

const promptNeedles = (promptText) => {
  const raw = String(promptText || "");
  const norm = normalizePromptNeedle(raw);
  const out = [];
  if (norm.length >= 8) out.push(norm.slice(-Math.min(64, norm.length)));
  const m = raw.match(/\bnonce[:=]\s*(\S+)/i);
  if (m) out.push(normalizePromptNeedle(m[1]));
  return [...new Set(out.filter(Boolean))];
};

/** last-user: last user turn must contain every needle. any-turn: some turn contains every needle. */
const userTurnMatchesPrompt = (turns, promptText, { needleScope = "last-user" } = {}) => {
  const needles = promptNeedles(promptText);
  if (!needles.length) return true;
  if (needleScope === "any-turn") {
    const pool = (turns || []).filter((t) => (t.text || "").trim());
    return pool.some((t) => {
      const n = normalizePromptNeedle(t.text);
      return needles.every((needle) => n.includes(needle));
    });
  }
  const users = (turns || []).filter((t) => t.role === "user" && (t.text || "").trim());
  if (!users.length) return false;
  const last = normalizePromptNeedle(users[users.length - 1].text);
  return needles.every((needle) => last.includes(needle));
};

const expandShowMoreIn = (el) => {
  if (!el) return 0;
  let n = 0;
  const nodes = [
    ...el.querySelectorAll(
      "button, [role='button'], a, [data-test-id='luminous-expand-button']"
    ),
  ];
  for (const btn of nodes) {
    const aria = (btn.getAttribute("aria-label") || "").trim();
    const text = (btn.textContent || "").trim();
    const testId = btn.getAttribute("data-test-id") || "";
    const isExpand =
      testId === "luminous-expand-button" ||
      /^show more$/i.test(aria) ||
      /^expand$/i.test(aria) ||
      /^show more$/i.test(text) ||
      /^expand$/i.test(text);
    if (!isExpand) continue;
    try {
      btn.click();
      n += 1;
    } catch {
      /* ignore */
    }
  }
  return n;
};

const turnsLookComplete = (
  turns,
  { minTurns, promptText, needleScope = "last-user", requireModel = false }
) => {
  const hasUser = turns.some((t) => t.role === "user" && (t.text || "").trim());
  const hasModel = turns.some(
    (t) => (t.role === "gemini" || t.role === "model") && (t.text || "").trim()
  );
  const promptOk = !promptText || userTurnMatchesPrompt(turns, promptText, { needleScope });
  return turns.length >= minTurns && hasUser && promptOk && (!requireModel || hasModel);
};

const lastTurnText = (turns, rolePred) => {
  const hits = (turns || []).filter((t) => rolePred(t) && String(t.text || "").trim());
  return hits.length ? String(hits[hits.length - 1].text || "") : "";
};

/** Prefer DOM when last user matches and DOM assistant is longer / RPC missing model. */
const preferDomByText = (dom, rpcTurns, promptText, needleScope = "last-user") => {
  if (!dom?.length) return false;
  if (
    promptText &&
    !userTurnMatchesPrompt(dom, promptText, { needleScope })
  ) {
    return false;
  }
  const domAssist = lastTurnText(
    dom,
    (t) => t.role === "gemini" || t.role === "model"
  );
  const rpcAssist = lastTurnText(
    rpcTurns || [],
    (t) => t.role === "gemini" || t.role === "model"
  );
  if (domAssist && !rpcAssist) return true;
  if (domAssist.length > rpcAssist.length + 40) return true;
  return false;
};

const extractTurnsWithRetry = async (
  conversationId,
  {
    minTurns = 1,
    timeoutMs = 40000,
    promptText = null,
    preferDom = false,
    needleScope = "last-user",
    requireModel = false,
  } = {}
) => {
  const start = Date.now();
  let last = { turns: [], complete: false };
  let attempt = 0;
  const lookOpts = { minTurns, promptText, needleScope, requireModel };
  while (Date.now() - start < timeoutMs) {
    attempt += 1;
    if (preferDom || attempt === 1) {
      const dom = scrapeDomTurns();
      if (turnsLookComplete(dom, lookOpts)) {
        return { turns: dom, complete: true, source: ExtractSource.DOM };
      }
    }
    if (!preferDom || attempt >= 2) {
      try {
        last = await extractFullThread(conversationId);
        last.source = ExtractSource.RPC;
        if (turnsLookComplete(last.turns || [], lookOpts)) {
          return last;
        }
      } catch (err) {
        if (Date.now() - start > timeoutMs - 2000) throw err;
      }
    }
    await H.sleep(H.sampleGauss(2200, 400, 1400, 3500));
  }
  const dom = scrapeDomTurns();
  if (preferDomByText(dom, last.turns || [], promptText, needleScope)) {
    const ok = turnsLookComplete(dom, lookOpts);
    return { turns: dom, complete: !!ok, source: ExtractSource.DOM };
  }
  return last;
};

const assertOnConversation = (wantId) => {
  const have = conversationIdFromUrl();
  const want = String(wantId || "").toLowerCase();
  if (!want) return have;
  if (have !== want) {
    throw new Error(`wrong conversation open: have=${have || "none"} want=${want}`);
  }
  return have;
};

const scrapeConversations = ({ query, limit, offset }) => {
  const q = (query || "").toLowerCase();
  const links = [...document.querySelectorAll('a[href*="/app/"]')];
  const seen = new Set();
  const rows = [];
  for (const a of links) {
    const href = a.getAttribute("href") || "";
    const m = href.match(/\/app\/([a-f0-9]+)/i);
    if (!m) continue;
    const id = m[1].toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    const title = (a.getAttribute("aria-label") || a.textContent || id).replace(/\s+/g, " ").trim();
    if (q && !title.toLowerCase().includes(q) && !id.includes(q)) continue;
    rows.push({ conversation_id: id, title, source: SearchSource.GEMINI_LIVE });
  }
  return rows.slice(offset || 0, (offset || 0) + (limit || 20));
};

const remoteSearchConversations = async (params) => {
  // Wheel-scroll the sidebar (not scrollTop+=) so it looks like real input.
  for (let i = 0; i < 5; i++) {
    await H.humanScroll(H.rand(280, 420));
    await H.betweenActions();
  }
  return {
    hits: scrapeConversations(params).map((h) => ({
      ...h,
      account: detectAccount(),
    })),
  };
};

const remoteSearchMessages = async (params) => {
  const id = params.conversation_id || conversationIdFromUrl();
  if (!id) throw new Error("conversation_id required");
  // Background should already open this conversation; fail loudly if not.
  assertOnConversation(id);
  const qRaw = params.query || "";
  const qNorm = qRaw ? normalizePromptNeedle(qRaw) : "";

  let rpcTurns;
  let complete;
  let source;
  try {
    const rpc = await extractFullThread(id);
    rpcTurns = rpc.turns || [];
    complete = rpc.complete !== false;
    source = ExtractSource.RPC;
  } catch {
    rpcTurns = scrapeDomTurns();
    complete = false;
    source = ExtractSource.DOM;
  }

  const toRows = (list) =>
    (list || []).map((t) => ({
      source: SearchSource.GEMINI_LIVE,
      conversation_id: id,
      title: pageTitle(),
      role: t.role,
      text: t.text,
      account: detectAccount(),
    }));
  const filterHits = (list) => {
    if (!qNorm) return list;
    return list.filter((r) => normalizePromptNeedle(r.text).includes(qNorm));
  };

  let rows = filterHits(toRows(rpcTurns));

  if (qNorm && !rows.length) {
    for (const el of document.querySelectorAll("user-query, model-response")) {
      expandShowMoreIn(el);
    }
    const anchor =
      latestModelResponseEl() || document.querySelector("user-query") || document.body;
    const chatRoot = H.resolveScrollRoot(anchor);
    for (let i = 0; i < 8; i++) {
      const domRows = filterHits(toRows(scrapeDomTurns()));
      if (domRows.length) {
        const offset = params.offset || 0;
        const limit = params.limit || 20;
        return {
          hits: domRows.slice(offset, offset + limit),
          complete: false,
          turns: rpcTurns,
          source,
        };
      }
      try {
        await H.humanScrollInRoot(
          chatRoot,
          -Math.round(sampleGauss(320, 80, 160, 480))
        );
      } catch {
        /* ignore */
      }
      await gSleep(400, 100, 200, 700);
    }
  }

  if (qNorm && !rows.length) {
    return { hits: [], complete: false, turns: rpcTurns, source };
  }

  const offset = params.offset || 0;
  const limit = params.limit || 20;
  return { hits: rows.slice(offset, offset + limit), complete, turns: rpcTurns, source };
};

const remoteListModels = async (params = {}, emit) => {
  Page.throwIfRemoteAborted();
  const listed = await Models.listUnlockedModels(params || {}, emit);
  Page.throwIfRemoteAborted();
  // Newer scrapers return { models, locked, debug, thinking_levels }; keep array return compatible.
  const models = Array.isArray(listed) ? listed : listed?.models || [];
  const locked = Array.isArray(listed) ? [] : listed?.locked || [];
  const debug = Array.isArray(listed) ? undefined : listed?.debug;
  const thinking_levels = Array.isArray(listed)
    ? undefined
    : listed?.thinking_levels || listed?.debug?.thinking_levels;
  return {
    models,
    locked,
    thinking_levels: thinking_levels || [],
    debug,
    account: detectAccount(),
    conversation_id: conversationIdFromUrl(),
  };
};

const stripChromeClone = (el) => {
  const clone = el.cloneNode(true);
  for (const bad of clone.querySelectorAll("script, style, svg, noscript")) {
    bad.remove();
  }
  return clone;
};

const remotePageHtml = (params = {}) => {
  const rawMax = params.max_chars;
  const maxChars =
    rawMax == null || rawMax === ""
      ? null
      : Math.max(1000, Math.min(20_000_000, Number(rawMax) || 0));
  const selector = (params.selector || "").trim() || null;
  let matchCount = null;
  let html;
  let scope = "document";
  let turnCount = 0;

  if (selector) {
    const nodes = [...document.querySelectorAll(selector)];
    matchCount = nodes.length;
    html = nodes.map((n) => stripChromeClone(n).outerHTML).join("\n");
    scope = "selector";
  } else {
    const turns = [...document.querySelectorAll("user-query, model-response")];
    turnCount = turns.length;
    if (turns.length) {
      html = turns.map((n) => stripChromeClone(n).outerHTML).join("\n");
      scope = "turns";
    } else {
      const roots = [
        document.querySelector("infinite-scroller"),
        document.querySelector("[class*='conversation-container' i]"),
        document.querySelector("main"),
      ].filter(Boolean);
      const chatRoot = roots.find(
        (r) => r.querySelector("user-query, model-response") || r.querySelector("message-content")
      );
      if (chatRoot) {
        html = stripChromeClone(chatRoot).outerHTML;
        scope = "chat-root";
      } else {
        html = document.documentElement?.outerHTML || document.body?.outerHTML || "";
      }
    }
  }

  const length = html.length;
  let truncated = false;
  if (maxChars != null && length > maxChars) {
    html = html.slice(0, maxChars);
    truncated = true;
  }
  return {
    url: location.href,
    title: document.title || "",
    conversation_id: conversationIdFromUrl(),
    account: detectAccount(),
    html,
    length,
    truncated,
    scope,
    turn_count: turnCount,
    selector: selector || undefined,
    match_count: matchCount ?? undefined,
    max_chars: maxChars ?? undefined,
  };
};

const findNewChatControl = () => {
  const sels = [
    'a[aria-label*="New chat" i]',
    'button[aria-label*="New chat" i]',
    '[data-test-id*="new-chat" i]',
    'a[href="/app"]',
    'a[href="https://gemini.google.com/app"]',
  ];
  for (const s of sels) {
    for (const el of document.querySelectorAll(s)) {
      const t = `${el.getAttribute("aria-label") || ""} ${el.textContent || ""}`.trim();
      // Require an accessible "New chat" name — bare /app href is often the logo.
      if (!/new chat/i.test(t)) continue;
      const r = el.getBoundingClientRect?.();
      if (r && r.width > 2 && r.height > 2) return el;
    }
  }
  return null;
};

/** Force a blank Gemini thread before compose when no conversation_id was requested. */
const ensureNewChat = async ({ debug = false } = {}) => {
  Page.throwIfRemoteAborted();
  const turnCount = () =>
    document.querySelectorAll("user-query, model-response").length;
  // Blank = no cid AND no turns. "/app" with remounted densify still has turns.
  const isBlank = () => !conversationIdFromUrl() && turnCount() === 0;
  const confirmBlank = async () => {
    if (!isBlank()) return false;
    await gSleep(280, 60, 140, 450);
    return isBlank();
  };
  if (await confirmBlank()) {
    // Fresh active:false tab still needs activation before picker/compose.
    await H.focusTab({ stealOsFocus: false });
    return { ok: true, skipped: true, conversation_id: conversationIdFromUrl() };
  }

  const ctrl = findNewChatControl();
  if (!ctrl) {
    const msg =
      "fresh query landed on an existing thread and New chat control was not found";
    if (debug) throw Models.failWithDebug(msg, "new_chat_missing");
    throw new Error(msg);
  }
  // Tab-active only first; OS steal if blank never arrives.
  await H.focusTab({ stealOsFocus: false });
  await H.humanClick(ctrl);
  const deadline = Date.now() + sampleGauss(9000, 1200, 6000, 14000);
  const stallAt = Date.now() + sampleGauss(4200, 700, 2800, 5500);
  let stoleOnStall = false;
  while (Date.now() < deadline) {
    Page.throwIfRemoteAborted();
    if (await confirmBlank()) {
      return { ok: true, skipped: false, conversation_id: conversationIdFromUrl() };
    }
    if (!stoleOnStall && Date.now() >= stallAt) {
      stoleOnStall = true;
      await H.focusTab({ stealOsFocus: true });
      const again = findNewChatControl();
      if (again) {
        try {
          await H.humanClick(again);
        } catch {
          /* keep polling */
        }
      }
    }
    await gSleep(380, 80, 180, 700);
  }
  const cid = conversationIdFromUrl();
  const turns = turnCount();
  if (cid || turns > 0) {
    const msg = `fresh query still on existing thread ${cid || "no-id"} with ${turns} turns`;
    if (debug) throw Models.failWithDebug(msg, "new_chat_failed");
    throw new Error(msg);
  }
  return { ok: true, skipped: false, conversation_id: cid };
};

const selectModelForQuery = async (params, emit) => {
  const modelRequested = params.model || null;
  const effortRequested = params.effort || (params.model ? Effort.MEDIUM : null);
  let modelActualLabel = Models.readActiveModelLabel();
  if (!modelRequested) {
    return { modelRequested, effortRequested, modelActualLabel };
  }
  Page.throwIfRemoteAborted();
  await emit(EventType.MODEL_SELECTED, {
    phase: ModelSelectPhase.OPENING,
    model: modelRequested,
  });
  const sel = await Models.selectModelAndEffort(
    modelRequested,
    effortRequested || Effort.MEDIUM,
    { debug: !!params.debug }
  );
  await emit(EventType.MODEL_SELECTED, sel);
  modelActualLabel = sel.label || Models.readActiveModelLabel();
  await emit(EventType.DELTA, {
    composing: true,
    response_len: 0,
    compose_phase: "model",
  });
  return { modelRequested, effortRequested, modelActualLabel };
};

const composePromptInGemini = async (text, params, emit) => {
  Page.throwIfRemoteAborted();
  const composer = findComposer();
  if (!composer) {
    if (params.debug) throw Models.failWithDebug("composer not found", "composer_not_found");
    throw new Error("composer not found");
  }
  // Quiet path: activate tab only; steal OS focus only if type fails.
  await H.focusTab({ stealOsFocus: false });
  try {
    await H.humanKey(composer, "Escape");
  } catch {
    /* ignore */
  }
  await gSleep(900, 250, 450, 1600);
  Page.throwIfRemoteAborted();
  try {
    await H.wanderPointer();
  } catch {
    /* ignore */
  }
  await H.betweenActions();
  await emit(EventType.DELTA, {
    composing: true,
    response_len: 0,
    compose_phase: "before_type",
  });
  Page.throwIfRemoteAborted();
  try {
    composer.focus?.();
  } catch {
    /* ignore */
  }
  try {
    await H.humanType(composer, text);
  } catch (err) {
    if (err?.cancelled || err?.aborted) throw err;
    // Stall recovery: steal OS focus once and retry type.
    await H.focusTab({ stealOsFocus: true });
    try {
      composer.focus?.();
    } catch {
      /* ignore */
    }
    try {
      await H.humanType(composer, text);
    } catch (err2) {
      if (err2?.cancelled || err2?.aborted) throw err2;
      if (params.debug) {
        throw Models.failWithDebug(
          String(err2?.message ?? err2),
          err2?.composeFailed ? "compose_failed" : "compose_error"
        );
      }
      throw err2;
    }
  }
  Page.throwIfRemoteAborted();
  await emit(EventType.DELTA, {
    composing: true,
    response_len: 0,
    compose_phase: "after_type",
  });
  if (!H.composerHasPrompt(composer, text)) {
    // Quiet type looked ok but buffer incomplete — steal + retype once.
    await H.focusTab({ stealOsFocus: true });
    try {
      composer.focus?.();
    } catch {
      /* ignore */
    }
    try {
      await H.humanType(composer, text);
    } catch (err) {
      if (err?.cancelled || err?.aborted) throw err;
      if (params.debug) {
        throw Models.failWithDebug(
          String(err?.message ?? err),
          err?.composeFailed ? "compose_failed" : "compose_error"
        );
      }
      throw err;
    }
    if (!H.composerHasPrompt(composer, text)) {
      const msg = "composer does not contain full prompt; refusing to send";
      if (params.debug) throw Models.failWithDebug(msg, "compose_failed");
      throw new Error(msg);
    }
  }
  // Paste images after text compose (humanType clears the composer) and before submit.
  if (Array.isArray(params.images) && params.images.length) {
    await emit(EventType.DELTA, { composing: true, response_len: 0, attaching: true });
    await pasteImagesIntoComposer(composer, params.images, params);
    Page.throwIfRemoteAborted();
    await emit(EventType.DELTA, { composing: true, response_len: 0, attaching: false });
  }
  await H.betweenActions();
  return composer;
};

// Do NOT treat composer-clear alone as success (newline / false clear).
const submitStarted = (snap) => {
  if (!snap.generating && isGenerating()) return true;
  if (responseTextLen() > snap.responseLen) return true;
  if (document.querySelectorAll("user-query").length > snap.userQueries) return true;
  return false;
};

const pollSubmitStart = async (snap, deadlineMs) => {
  const ok = await pollUntil({
    signal: Page.getRemoteAbortSignal(),
    deadlineMs,
    mean: 280,
    sigma: 70,
    lo: 140,
    hi: 480,
    sample: () => {
      Page.throwIfRemoteAborted();
      return submitStarted(snap) ? true : null;
    },
  });
  return !!ok || submitStarted(snap);
};

/** Fallback path = stall → optional steal so CDP click lands. */
const trySendClick = async (composer, send, snap, { steal = true } = {}) => {
  if (steal) await H.focusTab({ stealOsFocus: true });
  const btn =
    findSendButton(composer, { requireEnabled: true }) ||
    send ||
    findSendButton(composer, { requireEnabled: true });
  if (!btn) return false;
  await H.humanClick(btn, { forceCdp: true });
  return pollSubmitStart(snap, sampleGauss(3200, 500, 2200, 4200));
};

const submitPromptAndWaitForCid = async (composer, text, params, emit) => {
  Page.throwIfRemoteAborted();
  const snapBefore = {
    responseLen: responseTextLen(),
    userQueries: document.querySelectorAll("user-query").length,
    generating: isGenerating(),
  };

  let send;
  try {
    send = await waitForSendEnabled(composer, params);
  } catch (err) {
    if (err?.sendDisabled) {
      const msg = String(err.message || "send button stayed disabled");
      if (params.debug) throw Models.failWithDebug(msg, "send_disabled");
      throw err;
    }
    throw err;
  }

  // Quiet first attempt: tab-active only (no OS steal).
  await H.focusTab({ stealOsFocus: false });
  try {
    composer.focus();
  } catch {
    /* ignore */
  }

  let enterErr = null;
  try {
    await H.humanKey(composer, "Enter", { requireCdp: true });
  } catch (err) {
    enterErr = err;
  }
  let started = await pollSubmitStart(snapBefore, sampleGauss(3200, 500, 2200, 4200));

  if (!started) {
    // Enter didn't start generation — steal + Send click.
    try {
      started = await trySendClick(composer, send, snapBefore, { steal: true });
    } catch (err) {
      if (!enterErr) enterErr = err;
    }
  }
  // Still stuck / not visible — steal + Enter + click again.
  if (!started) {
    await H.focusTab({ stealOsFocus: true });
    try {
      composer.focus();
    } catch {
      /* ignore */
    }
    try {
      await H.humanKey(composer, "Enter", { requireCdp: true });
    } catch {
      /* click next */
    }
    started = await pollSubmitStart(snapBefore, sampleGauss(2800, 400, 2000, 3500));
    if (!started) {
      try {
        started = await trySendClick(composer, send, snapBefore, { steal: false });
      } catch {
        /* fall through */
      }
    }
  }

  if (!started) {
    const disabled = findSendButton(composer, { requireEnabled: false });
    const msg = disabled && !sendButtonEnabled(disabled)
      ? "send button stayed disabled"
      : enterErr
        ? `submit not accepted (${String(enterErr.message || enterErr)})`
        : "submit not accepted";
    if (params.debug) {
      throw Models.failWithDebug(
        msg,
        disabled && !sendButtonEnabled(disabled) ? "send_disabled" : "submit_failed"
      );
    }
    throw Object.assign(new Error(msg), {
      sendDisabled: !!(disabled && !sendButtonEnabled(disabled)),
    });
  }

  let id = conversationIdFromUrl();
  for (let i = 0; i < 24 && !id; i++) {
    Page.throwIfRemoteAborted();
    await gSleep(260, 60, 140, 450);
    id = conversationIdFromUrl();
  }
  await emit(EventType.SUBMITTED, { conversation_id: id });
  return id;
};

const snapUserPromptDom = async () => {
  const userNodes = document.querySelectorAll("user-query");
  const lastUserEl = userNodes.length ? userNodes[userNodes.length - 1] : null;
  const snapUserText = lastUserEl ? textFromTurnEl(lastUserEl, "user") : "";
  if (lastUserEl) {
    try {
      await H.scrollIntoViewHuman(lastUserEl);
    } catch {
      /* soft-fail */
    }
    await gSleep(200, 50, 100, 360);
  }
  return snapUserText;
};

const snapAssistantDom = async () => {
  const el = latestModelResponseEl();
  if (!el) return "";
  expandShowMoreIn(el);
  await gSleep(180, 45, 80, 320);
  return textFromTurnEl(el, "gemini") || "";
};

/** True when the last model-response sits after a user turn that matches this prompt. */
const assistantFollowsPromptUser = (promptText) => {
  const nodes = [...document.querySelectorAll("user-query, model-response")];
  if (!nodes.length) return false;
  let lastUserIdx = -1;
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].tagName.toLowerCase().includes("user")) lastUserIdx = i;
  }
  if (lastUserIdx < 0) return false;
  const userText = textFromTurnEl(nodes[lastUserIdx], "user");
  if (
    !userTurnMatchesPrompt([{ role: "user", text: userText }], promptText, {
      needleScope: "last-user",
    })
  ) {
    return false;
  }
  const last = nodes[nodes.length - 1];
  return lastUserIdx < nodes.length - 1 && last.tagName.toLowerCase().includes("model");
};

const extractQueryTurns = async (id, text, gen, timeoutMs) => {
  const extractBudget = Math.min(
    45_000,
    Math.max(8_000, timeoutMs - (gen?.elapsed_ms || 0) - 5_000)
  );
  return extractTurnsWithRetry(id, {
    minTurns: 1,
    timeoutMs: extractBudget,
    promptText: text,
    preferDom: true,
    needleScope: "last-user",
    requireModel: true,
  });
};

const isUserTurn = (turn) => turn?.role === TurnRole.USER;
const isAssistantTurn = (turn) =>
  turn?.role === TurnRole.GEMINI || turn?.role === TurnRole.MODEL;

const salvageTurnsWithSnap = (
  turns,
  complete,
  source,
  text,
  snapUserText,
  snapAssistantText,
  { sawGen = false, peakLen = 0, preSubmitLen = 0 } = {}
) => {
  let nextTurns = turns || [];
  let nextComplete = complete;
  let nextSource = source;
  let hasPrompt = userTurnMatchesPrompt(nextTurns, text, { needleScope: "last-user" });
  let hasAssistant = nextTurns.some(
    (t) => isAssistantTurn(t) && String(t.text || "").trim()
  );

  if (
    !hasPrompt &&
    snapUserText &&
    userTurnMatchesPrompt([{ role: TurnRole.USER, text: snapUserText }], text, {
      needleScope: "last-user",
    })
  ) {
    const userMatches = nextTurns.some(
      (t) =>
        isUserTurn(t) &&
        userTurnMatchesPrompt([{ role: TurnRole.USER, text: t.text }], text, {
          needleScope: "last-user",
        })
    );
    if (!userMatches) {
      nextTurns = [
        { role: TurnRole.USER, text: snapUserText, ts_sec: null, ts_nanos: 0 },
        ...nextTurns,
      ];
    }
    hasPrompt = true;
  }

  const snap = String(snapAssistantText || "").trim();
  const snapBelongs =
    !!sawGen &&
    snap.length >= 1 &&
    peakLen > preSubmitLen + 5 &&
    assistantFollowsPromptUser(text);
  if (!hasAssistant && snapBelongs) {
    nextTurns = [
      ...nextTurns,
      { role: TurnRole.GEMINI, text: snapAssistantText, ts_sec: null, ts_nanos: 0 },
    ];
    hasAssistant = true;
    nextComplete = true;
    nextSource = ExtractSource.DOM;
  } else if (hasPrompt && hasAssistant) {
    nextComplete = true;
  }

  if (!nextTurns.length || nextComplete === false || !hasPrompt || !hasAssistant) {
    const users = nextTurns.filter((t) => isUserTurn(t) && (t.text || "").trim());
    const userHead = String(users[users.length - 1]?.text || "").slice(0, 80);
    throw new Error(
      `stale or empty extract after query (turns=${nextTurns.length}, complete=${nextComplete}, ` +
        `prompt=${hasPrompt}, assistant=${hasAssistant}, user_head=${JSON.stringify(userHead)})`
    );
  }
  return { turns: nextTurns, complete: nextComplete, source: nextSource };
};

const runQueryGenerationWait = async (timeoutMs, emit) => {
  let gen;
  let waitErr = null;
  try {
    gen = await waitForGenerationEnd(timeoutMs, (p) => emit(EventType.DELTA, p));
  } catch (err) {
    if (err?.captcha) throw err;
    // Timeout/error during the wait. Salvage a finished server turn before failing.
    waitErr = err;
    gen = {
      sawGen: true,
      peakLen: responseTextLen(),
      elapsed_ms: timeoutMs,
      timedOut: true,
      aborted: true,
    };
  }
  // Hard/idle exit and broker cancel both continue into snap + extract.
  if (gen?.aborted || Page.isRemoteAborted()) Page.setRemoteAborted(false);
  return { gen, waitErr };
};

const snapQueryDomArtifacts = async () => {
  let snapUserText = "";
  try {
    snapUserText = await snapUserPromptDom();
  } catch {
    /* scroll must not drop salvage */
  }
  try {
    await readLastReplyHuman({ reason: "post_done" });
  } catch {
    /* optional */
  }
  let snapAssistantText = "";
  try {
    snapAssistantText = await snapAssistantDom();
  } catch {
    /* DOM read must not drop salvage */
  }
  return { snapUserText, snapAssistantText };
};

const remoteQuery = async (params, emit) => {
  const text = params.text || "";
  if (!text) throw new Error("query text required");
  Page.throwIfRemoteAborted();

  if (params.conversation_id) {
    assertOnConversation(params.conversation_id);
  } else {
    await ensureNewChat({ debug: !!params.debug });
  }

  const { modelRequested, effortRequested, modelActualLabel } = await selectModelForQuery(
    params,
    emit
  );
  const composer = await composePromptInGemini(text, params, emit);
  const preSubmitLen = responseTextLen();
  let id = await submitPromptAndWaitForCid(composer, text, params, emit);

  const timeoutMs = Math.max(15, Math.min(600, Number(params.timeout_s) || 180)) * 1000;
  const { gen, waitErr } = await runQueryGenerationWait(timeoutMs, emit);
  const { snapUserText, snapAssistantText } = await snapQueryDomArtifacts();

  id = conversationIdFromUrl() || id;
  for (let i = 0; i < 20 && !id; i++) {
    if (Page.isRemoteAborted()) break;
    await gSleep(260, 60, 140, 450);
    id = conversationIdFromUrl();
  }
  if (!id) {
    if (waitErr) throw waitErr;
    throw new Error("conversation id missing after submit");
  }

  const afterLabel = Models.readActiveModelLabel();
  const chipUnreadable = !!(modelRequested && !afterLabel);
  const matchesRequested =
    !modelRequested ||
    (!!afterLabel && Models.chipMatches(afterLabel, modelRequested));
  const modelChanged = !!(modelRequested && !matchesRequested);
  if (modelChanged) {
    await emit(EventType.MODEL_CHANGED, {
      from: modelRequested,
      to: afterLabel,
      reason: chipUnreadable ? "chip_unreadable" : "chip_mismatch_or_auto_switch",
    });
  }

  let extracted;
  try {
    // Near the hard cap (or after broker cancel) keep extract inside the
    // salvage window — do not start another full timeout.
    const nearCap = (gen?.elapsed_ms || 0) > timeoutMs - 20_000;
    const hurried = !!(gen?.aborted || (gen?.timedOut && nearCap));
    const extractGen = hurried
      ? { ...gen, elapsed_ms: Math.max(Number(gen?.elapsed_ms) || 0, timeoutMs - 12_000) }
      : gen;
    extracted = await extractQueryTurns(id, text, extractGen, timeoutMs);
  } catch (err) {
    if (err?.captcha) throw err;
    extracted = { turns: scrapeDomTurns(), complete: false, source: ExtractSource.DOM };
  }
  let turns = extracted.turns || [];
  let complete = extracted.complete;
  let source = extracted.source;
  try {
    ({ turns, complete, source } = salvageTurnsWithSnap(
      turns,
      complete,
      source,
      text,
      snapUserText,
      snapAssistantText,
      {
        sawGen: !!gen?.sawGen,
        peakLen: gen?.peakLen || 0,
        preSubmitLen,
      }
    ));
  } catch (err) {
    if (err?.captcha) throw err;
    if (waitErr) throw waitErr;
    throw err;
  }

  try {
    const skimEl = latestModelResponseEl();
    if (skimEl) {
      const r = skimEl.getBoundingClientRect();
      if (r.bottom > window.innerHeight * 0.85 || r.top > window.innerHeight * 0.55) {
        await readLastReplyHuman({ reason: "post_extract" });
      }
    }
  } catch {
    /* soft-fail */
  }
  await emit(EventType.TURN, {
    conversation_id: id,
    turn_count: turns.length,
    extract_source: source || ExtractSource.DOM,
  });

  try {
    await chrome.runtime.sendMessage({
      type: MsgType.TRUSTED_INPUT,
      action: TrustedAction.DETACH,
    });
  } catch {
    /* ignore */
  }

  const images = collectTurnImages(turns);
  return {
    conversation_id: id,
    title: pageTitle(),
    turns,
    images,
    complete,
    model: modelRequested,
    effort: effortRequested,
    model_requested: modelRequested,
    model_actual: afterLabel || modelActualLabel,
    model_changed: !!modelChanged,
    chip_unreadable: !!chipUnreadable,
    account: detectAccount(),
  };
};

const KB_CS_SUPERSEDE = "kb-gemini-cs-supersede";

const runRemoteKind = async (kind, params, emit) => {
  switch (kind) {
    case CommandKind.LIST_MODELS:
      return remoteListModels(params || {}, emit);
    case CommandKind.PAGE_HTML:
      return remotePageHtml(params || {});
    case CommandKind.SEARCH:
      return params.conversation_id
        ? await remoteSearchMessages(params)
        : await remoteSearchConversations(params);
    case CommandKind.QUERY:
      return remoteQuery(params || {}, emit);
    default:
      throw Object.assign(new Error(`unknown kind ${kind}`), { unknownKind: true });
  }
};

const handleRemoteMessage = (msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  switch (msg.type) {
    case MsgType.PUSH_NOW:
      runExtractAndSend({ force: true }).then(() => sendResponse({ ok: true }));
      return true;

    case MsgType.PING:
      sendResponse({
        ok: true,
        build: EXT_BUILD,
        contentHash: CONTENT_HASH,
        conversation_id: conversationIdFromUrl(),
        account: detectAccount(),
        title: pageTitle(),
      });
      return true;

    case MsgType.REMOTE_CANCEL: {
      const cid = msg.commandId;
      // Cancel is per command. A stale cancel for another id must not abort this tab's slot.
      const activeId = Page.getRemoteCommandId();
      if (cid && activeId && cid !== activeId) {
        sendResponse({ ok: true, ignored: true });
        return true;
      }
      Page.setRemoteAborted(true);
      sendResponse({ ok: true, aborted: true });
      return true;
    }

    case MsgType.REMOTE: {
      // SW only dispatches REMOTE when it owns this tab slot. A stuck
      // remoteActive (killed CLI / finally skipped after gen bump) must not
      // reject forever — abort the stale holder and take over.
      if (Page.isRemoteActive()) {
        Page.setRemoteAborted(true);
        Page.bumpGeneration();
        Page.setRemoteActive(false);
        Page.setRemoteCommandId(null);
      }
      const { commandId, kind, params } = msg;
      const genAtStart = Page.generation();
      Page.setRemoteCommandId(commandId || null);
      Page.beginRemoteAbortScope();
      Page.setRemoteActive(true);
      (async () => {
        const stillMine = () => Page.generation() === genAtStart;
        const ownsSlot = () => Page.getRemoteCommandId() === commandId;
        const emit = async (type, payload) => {
          if (!stillMine() || Page.isRemoteAborted()) return;
          chrome.runtime.sendMessage({
            type: MsgType.REMOTE_EVENT,
            commandId,
            eventType: type,
            payload: payload || {},
          });
        };
        try {
          const result = await runRemoteKind(kind, params || {}, emit);
          if (!stillMine()) return;
          if (Page.isRemoteAborted()) {
            sendResponse({
              ok: false,
              error: "command cancelled",
              cancelled: true,
            });
            return;
          }
          sendResponse({ ok: true, result });
        } catch (err) {
          if (!stillMine()) return;
          if (err?.unknownKind) {
            sendResponse({ ok: false, error: String(err?.message ?? err) });
            return;
          }
          sendResponse({
            ok: false,
            error: String(err?.message ?? err),
            captcha: !!err?.captcha,
            cancelled: !!err?.cancelled,
            debug_html: err?.debug_html,
            debug_reason: err?.debug_reason,
            debug_html_length: err?.debug_html_length,
            debug_url: err?.debug_url,
            debug_title: err?.debug_title,
            debug_menu: err?.debug_menu,
          });
        } finally {
          // Clear our slot even if generation bumped mid-flight (avoid sticky lock).
          if (stillMine() || ownsSlot()) {
            Page.setRemoteActive(false);
            Page.clearRemoteCommandIdIf(commandId);
            if (stillMine()) Page.setRemoteAborted(false);
            Page.endRemoteAbortScope();
          }
        }
      })();
      return true;
    }

    default:
      return false;
  }
};

// Same-world re-inject of the same build must not tear down an in-flight query —
// but always rebind the abort hook to the page-state function.
if (Page.contentHashActive() === CONTENT_HASH && Page.contentListener()) {
  Page.bindThrowIfRemoteAborted();
} else {
  // New build or new world: ask prior worlds to dispose, then register.
  window.dispatchEvent(new Event(KB_CS_SUPERSEDE));
  Page.setContentHashActive(CONTENT_HASH);

  let csDisposed = false;
  const csDisposers = {
    onMessage: null,
    popstate: null,
    visibility: null,
    pollTimeoutIds: [],
  };

  const disposeContentBoot = () => {
    if (csDisposed) return;
    csDisposed = true;
    Page.setRemoteAborted(true);
    Page.bumpGeneration();
    Page.setRemoteActive(false);
    Page.setRemoteCommandId(null);
    Page.clearContentHashActiveIf(CONTENT_HASH);
    Page.setContentListener(null);
    if (csDisposers.onMessage) {
      chrome.runtime.onMessage.removeListener(csDisposers.onMessage);
      csDisposers.onMessage = null;
    }
    if (csDisposers.popstate) {
      window.removeEventListener("popstate", csDisposers.popstate);
      csDisposers.popstate = null;
    }
    if (csDisposers.visibility) {
      document.removeEventListener("visibilitychange", csDisposers.visibility);
      csDisposers.visibility = null;
    }
    for (const tid of csDisposers.pollTimeoutIds) clearTimeout(tid);
    csDisposers.pollTimeoutIds = [];
    Page.clearExtractDebounce();
  };

  window.addEventListener(KB_CS_SUPERSEDE, disposeContentBoot, { once: true });

  csDisposers.onMessage = handleRemoteMessage;
  chrome.runtime.onMessage.addListener(csDisposers.onMessage);
  Page.setContentListener(csDisposers.onMessage);
  Page.bindThrowIfRemoteAborted();

  // Soft URL poll instead of wrapping history.pushState (less fingerprintable).
  const pollUrlChange = () => {
    if (csDisposed) return;
    const id = conversationIdFromUrl();
    if (id && id !== Page.lastScheduledCid()) {
      Page.setLastScheduledCid(id);
      scheduleExtract();
    }
    const tid = setTimeout(pollUrlChange, sampleGauss(5200, 1100, 2800, 9000));
    csDisposers.pollTimeoutIds.push(tid);
  };
  csDisposers.pollTimeoutIds.push(
    setTimeout(pollUrlChange, sampleGauss(2800, 700, 1200, 5000))
  );

  csDisposers.popstate = scheduleExtract;
  window.addEventListener("popstate", csDisposers.popstate);

  csDisposers.visibility = () => {
    // Extract when shown again (mid-gen no longer steals OS focus on hide).
    if (document.visibilityState === "visible") scheduleExtract();
  };
  document.addEventListener("visibilitychange", csDisposers.visibility);

  scheduleExtract();
} // end boot for new hash / new world
