const DEFAULTS = {
  baseUrl: "https://api.openai.com/v1",
  apiKey: "",
  model: "gpt-4o-mini",
  targetLang: "English",
  sourceLang: "auto",
  sources: ["ja", "ja_vert"],
  enabledDefault: false,
  sites: {},
  autoRun: false,
  fontSize: 14,
  minConfidence: 42,
  maxSide: 3200,
  theme: "dark",
  vision: true,
  cover: false,
  download: false,
  presets: []
};

const SOURCE_LANGS = {
  auto: { label: "auto", sources: null },
  ja: { label: "Japanese", sources: ["ja", "ja_vert"] },
  zh: { label: "Chinese", sources: ["zh"] },
  ko: { label: "Korean", sources: ["ko"] },
  en: { label: "English", sources: ["en"] }
};

function sourceLang(settings) {
  return SOURCE_LANGS[settings.sourceLang] || SOURCE_LANGS.auto;
}

// Fixed source language beats the whitelist and tightens the OCR passes.
function sourcesFor(settings) {
  return sourceLang(settings).sources || settings.sources;
}

function sourceLine(settings) {
  const lang = sourceLang(settings).label;
  return lang === "auto"
    ? "Detect the source language from the image."
    : `The source text is ${lang}. Translate from ${lang}.`;
}

async function getSettings() {
  const stored = await chrome.storage.local.get(DEFAULTS);
  return { ...DEFAULTS, ...stored };
}

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get(DEFAULTS);
  await chrome.storage.local.set({ ...DEFAULTS, ...stored });
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({
    id: "translate-image",
    title: "Translate this image",
    contexts: ["image"]
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== "translate-image" || !tab?.id) return;
  chrome.tabs.sendMessage(tab.id, { type: "TRANSLATE_SRC", src: info.srcUrl }).catch(() => {});
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "translate-image") return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id) chrome.tabs.sendMessage(tab.id, { type: "TRANSLATE_HOVERED" }).catch(() => {});
});

let offscreenReady = null;
async function ensureOffscreen() {
  const has = await chrome.offscreen.hasDocument?.();
  console.log("[mt] offscreen has:", has);
  if (has) {
    await waitForOffscreen();
    return;
  }
  if (!offscreenReady) {
    offscreenReady = chrome.offscreen
      .createDocument({
        url: "offscreen.html",
        reasons: ["DOM_PARSER"],
        justification: "Run Tesseract OCR on page images"
      })
      .then(() => console.log("[mt] offscreen created"))
      .catch((err) => {
        console.log("[mt] offscreen error", err.message);
        offscreenReady = null;
        throw err;
      });
  }
  await offscreenReady;
  await waitForOffscreen();
}

async function waitForOffscreen(tries = 40) {
  for (let i = 0; i < tries; i++) {
    try {
      const reply = await chrome.runtime.sendMessage({ target: "offscreen", type: "PING" });
      if (reply?.ok) return;
    } catch {
      /* listener not registered yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Offscreen OCR document did not respond");
}

function bytesToBase64(bytes) {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

// Some image CDNs only answer when a Referer is present. Browsers treat
// Referer as forbidden for fetch(), so pass it through RequestInit.referrer and
// also as a header for hosts/proxies that read the header directly.
async function fetchImageAsDataUrl(src, referer) {
  const init = {};
  if (referer) {
    init.referrer = referer;
    init.headers = { Referer: referer };
  }
  const res = await timedFetch(src, init, 30000);
  if (!res.ok) throw new Error(`Image fetch failed: ${res.status}`);
  const type = (res.headers.get("content-type") || "image/jpeg").split(";")[0];
  const bytes = res.bytes ? await res.bytes() : new Uint8Array(await res.arrayBuffer());
  return `data:${type};base64,${bytesToBase64(bytes)}`;
}

function safeName(text) {
  return String(text || "")
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

function wrapLines(ctx, text, maxWidth) {
  const words = text.split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (line && ctx.measureText(next).width > maxWidth) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines;
}

// Burn the translations into a copy of the page image. Mirror the page overlay:
// by default the white box shrink-wraps the text and is centred on the detected
// region; with `cover` the whole region is painted instead. Painting the whole
// region always made the saved file look nothing like the page.
function drawBlock(ctx, block, baseFont, cover, scale = 1) {
  const maxW = block.w;
  const maxH = block.h;
  if (maxW < 4 || maxH < 4) return;
  const text = String(block.translation);
  const pad = 3 * Math.max(1, scale);

  ctx.save();
  ctx.beginPath();
  ctx.rect(block.x, block.y, block.w, block.h);
  ctx.clip();
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  const minSize = Math.max(7, Math.round(7 * Math.max(1, scale)));
  let size = Math.max(minSize, Math.min(baseFont, Math.floor(Math.min(maxH / 2, maxW / 3))));
  let lines = [];
  let textWidth = 0;
  for (; size >= minSize; size--) {
    ctx.font = `600 ${size}px "Segoe UI", system-ui, sans-serif`;
    lines = wrapLines(ctx, text, maxW - pad * 2);
    textWidth = lines.reduce((widest, line) => Math.max(widest, ctx.measureText(line).width), 0);
    if (lines.length * size * 1.12 <= maxH - pad * 2) break;
  }

  const lineHeight = Math.max(minSize, size) * 1.12;
  const boxW = cover ? maxW : Math.min(maxW, textWidth + pad * 2);
  const boxH = cover ? maxH : Math.min(maxH, lines.length * lineHeight + pad * 2);
  const boxX = block.x + (block.w - boxW) / 2;
  const boxY = block.y + (block.h - boxH) / 2;

  ctx.fillStyle = "rgba(255,255,255,0.94)";
  ctx.fillRect(boxX, boxY, boxW, boxH);
  ctx.fillStyle = "#111";
  const top = boxY + boxH / 2 - ((lines.length - 1) * lineHeight) / 2;
  lines.forEach((line, i) => ctx.fillText(line, boxX + boxW / 2, top + i * lineHeight));
  ctx.restore();
}

// `scale` is natural image width / displayed image width. Overlay font size is
// CSS px on the page; the saved file is at natural resolution, so both the size
// and every measurement must be multiplied by it.
async function downloadTranslation({ src, dataUrl, referer, meta = {}, result, fontSize = 14, cover = false, scale = 1 }) {
  const url = dataUrl || await fetchImageAsDataUrl(src, referer);
  const blob = await (await fetch(url)).blob();
  const bitmap = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close?.();

  const baseFont = Math.max(7, Math.round(fontSize * Math.max(1, scale)));
  for (const block of result.blocks) {
    if (!block.translation || block.translation === "-") continue;
    drawBlock(ctx, block, baseFont, cover, scale);
  }

  const out = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.92 });
  const bytes = new Uint8Array(await out.arrayBuffer());
  const encoded = `data:image/jpeg;base64,${bytesToBase64(bytes)}`;
  const base = safeName(meta.title || meta.host) || "translated";
  return chrome.downloads.download({
    url: encoded,
    filename: `manga-translator/${base}-${Date.now()}.jpg`,
    conflictAction: "uniquify",
    saveAs: false
  });
}

async function ocrImage(dataUrl, settings) {
  await ensureOffscreen();
  console.log("[mt] sending OCR");
  const reply = await chrome.runtime.sendMessage({
    target: "offscreen",
    type: "OCR",
    dataUrl,
    sources: settings.sources,
    minConfidence: settings.minConfidence,
    maxSide: settings.maxSide
  });
  console.log("[mt] ocr reply", JSON.stringify(reply ?? null).slice(0, 120));
  if (!reply?.ok) throw new Error(reply?.error || "OCR failed");
  return reply;
}
function extractJsonArray(text) {
  const trimmed = text.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  for (const candidate of [trimmed, (trimmed.match(/\[[\s\S]*\]/) || [])[0]]) {
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return null;
}

async function translateLines(lines, settings) {
  if (!lines.length) return [];
  if (!settings.apiKey) throw new Error("API key belum diisi.");

  const target = settings.targetLang || "English";
  const system = `Fix ragged OCR of manga/manhwa/comic panels, then translate to ${target}.
${sourceLine(settings)}
Input: JSON array of OCR fragments from one image.
Output ONLY a JSON array of ${target} strings, same length as the input. Never output source-language characters.
Drop OCR noise: stray latin/romaji junk (e.g. "DTs..kll.ahh"), repeated separator chars, and single letters that are not words. Keep real loanwords.
Speech: natural ${target}, no romaji. Onomatopoeia and short exclamations: keep the sound. Meaningless fragments: best guess or "-".
Example: input ["待 って く だ さ い"] -> output ["Please wait"]`;

  const caps = await modelCaps(settings);
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await timedFetch(`${settings.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${settings.apiKey}`
      },
      body: JSON.stringify({
        model: settings.model,
        temperature: 0.3,
        max_tokens: 4000 * (attempt + 1),
        ...reasoningParams(caps),
        ...veniceExtra(settings),
        messages: [
          { role: "system", content: system },
          { role: "user", content: JSON.stringify(lines) }
        ]
      })
    }, 90000);

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`API ${res.status}: ${body.slice(0, 200)}`);
    }

    const data = await res.json();
    const choice = data.choices?.[0];
    const content = choice?.message?.content || choice?.message?.reasoning || "";
    const parsed = extractJsonArray(content);
    if (!parsed && choice?.finish_reason === "length" && attempt === 0) continue;
    if (!parsed) throw new Error(`Jawaban model bukan JSON: ${content.slice(0, 160)}`);
    return lines.map((_, i) => String(parsed[i] ?? "").trim());
  }
  return [];
}

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

async function timedFetch(url, options, ms = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err.name === "AbortError") throw new Error(`Request timeout (${Math.round(ms / 1000)}s)`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function listModels(settings) {
  if (!settings.apiKey) throw new Error("API key belum diisi.");
  const res = await timedFetch(`${settings.baseUrl.replace(/\/$/, "")}/models`, {
    headers: { Authorization: `Bearer ${settings.apiKey}` }
  }, 15000);
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`API ${res.status}: ${body.slice(0, 160)}`);
  }
  const data = await res.json();
  const ids = (data.data || data.models || [])
    .map((m) => (typeof m === "string" ? m : m?.id || m?.name))
    .filter((id) => typeof id === "string" && id);
  if (!ids.length) throw new Error("Endpoint tidak mengembalikan daftar model.");
  return [...new Set(ids)].sort();
}

// venice_parameters is a Venice extension. Other gateways ignore it, but some
// third-party DeepSeek gateways stall for minutes when it is present, so only send
// it to Venice endpoints.
function veniceExtra(settings) {
  return /venice/i.test(settings.baseUrl) ? { venice_parameters: { disable_thinking: true } } : {};
}

function friendlyApiError(message) {  if (/API 404/.test(message)) {
    return `${message} — model tidak dikenal di endpoint ini. Klik "Daftar" untuk melihat model yang tersedia.`;
  }
  if (/API 401|API 403/.test(message)) return `${message} — API key ditolak.`;
  if (/API 400/.test(message) && /image/i.test(message)) return `${message} — model ini tidak menerima gambar; matikan vision.`;
  return message;
}

/* ---------- vision path ---------- */

// Models without image support answer 400/415 on the first attempt. Remember
// that per endpoint+model so the fallback does not pay a failed round-trip
// on every image. The cache expires: endpoints change models under a name.
const VISION_TTL = 30 * 60 * 1000;
const visionUnsupported = new Map();

function visionBlocked(key) {
  const at = visionUnsupported.get(key);
  if (!at) return false;
  if (Date.now() - at < VISION_TTL) return true;
  visionUnsupported.delete(key);
  return false;
}

function looksLikeVisionRejection(status, body) {
  if (status === 415) return true;
  if (status !== 400) return false;
  return /image|vision|modal|content[- ]type|unsupported/i.test(body);
}

// /models carries capability metadata on gateways that support it. Cache it so
// reasoning_effort goes only to models that advertise it.
const capsCache = new Map();

async function modelCaps(settings) {
  const key = `${settings.baseUrl}|${settings.model}`;
  const hit = capsCache.get(key);
  if (hit && Date.now() - hit.at < VISION_TTL) return hit.caps;
  let caps = null;
  try {
    const res = await timedFetch(`${settings.baseUrl.replace(/\/$/, "")}/models`, {
      headers: { Authorization: `Bearer ${settings.apiKey}` }
    }, 10000);
    if (res.ok) {
      const data = await res.json();
      const entry = (data.data || []).find((m) => m?.id === settings.model);
      if (entry) {
        caps = {
          reasoning: entry.capabilities?.reasoning ?? entry.reasoning != null,
          canDisable: entry.reasoning?.can_disable === true,
          efforts: entry.reasoning?.supported_efforts || []
        };
      }
    }
  } catch {
    /* capability lookup is optional */
  }
  capsCache.set(key, { at: Date.now(), caps });
  return caps;
}

// Append only reasoning parameters the model advertises. deepseek ignores
// reasoning_effort entirely; sending it there just looks like it works.
function reasoningParams(caps) {
  if (!caps) return {};
  if (caps.efforts?.length) {
    return { reasoning_effort: caps.efforts.includes("minimal") ? "minimal" : "low" };
  }
  if (caps.canDisable) return { reasoning: { enabled: false } };
  return {};
}

// Vision output includes reasoning tokens. Scale the budget with page pixels
// instead of a flat 4000 that a dense page can exhaust on thinking alone.
function visionBudget(width, height) {
  return Math.min(16000, 3000 + Math.round((width * height) / 1800));
}

async function shrinkForVision(dataUrl, maxSide = 2000, maxPixels = 4_000_000) {
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(
    1,
    maxSide / Math.max(bitmap.width, bitmap.height),
    Math.sqrt(maxPixels / (bitmap.width * bitmap.height))
  );
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = new OffscreenCanvas(w, h);
  canvas.getContext("2d").drawImage(bitmap, 0, 0, w, h);
  bitmap.close?.();
  const out = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.8 });
  return `data:image/jpeg;base64,${bytesToBase64(new Uint8Array(await out.arrayBuffer()))}`;
}

// The model now owns detection, so its boxes are used as-is unless degenerate.
function sanitizeRegion(raw, width, height) {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const nums = raw.map(Number);
  if (!nums.every(Number.isFinite)) return null;
  const clamp = (v) => Math.max(0, Math.min(1, v));
  const x0 = clamp(Math.min(nums[0], nums[2]));
  const x1 = clamp(Math.max(nums[0], nums[2]));
  const y0 = clamp(Math.min(nums[1], nums[3]));
  const y1 = clamp(Math.max(nums[1], nums[3]));
  const box = { x: x0 * width, y: y0 * height, w: (x1 - x0) * width, h: (y1 - y0) * height };
  if (box.w < 8 || box.h < 8) return null;
  if (box.w * box.h > width * height * 0.8) return null;
  // Model boxes hug the glyphs; the overlay must hide the original text, so pad.
  const pad = 0.3 * Math.max(box.w, box.h);
  const nx = Math.max(0, box.x - pad);
  const ny = Math.max(0, box.y - pad);
  const nx1 = Math.min(width, box.x + box.w + pad);
  const ny1 = Math.min(height, box.y + box.h + pad);
  return { x: nx, y: ny, w: nx1 - nx, h: ny1 - ny };
}

function iou(a, b) {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const interArea = ix * iy;
  return interArea / (a.w * a.h + b.w * b.h - interArea);
}

// One call per page: detect the text regions, read and translate them.
// `attempt` doubles the output budget: a reasoning model can exhaust it before
// writing any JSON, and the first result then arrives empty or truncated.
async function detectVision(dataUrl, width, height, settings, attempt = 0) {
  const key = `${settings.baseUrl}|${settings.model}`;
  if (visionBlocked(key)) return { blocks: [], retry: false, blocked: true };
  const target = settings.targetLang || "English";
  const caps = await modelCaps(settings);
  const image = await shrinkForVision(dataUrl);

  const system = `You are a manga translation engine. Look at the page image.
${sourceLine(settings)}
1. Find every speech bubble, caption, narration box and dialogue text area.
2. Read the full source text in it.
3. Translate it to ${target}.
Return ONLY a JSON array, one object per text area:
[{"text":"<${target} translation>","box":[x0,y0,x1,y1]}]
box = tight rectangle around the source TEXT inside that bubble, normalized 0..1 of the whole image, x0<x1 and y0<y1.
Rules:
- One entry per bubble. Translate the whole text of that bubble together, not word by word.
- Boxes must sit on the text itself, not on the whole bubble and not on the artwork.
- Never reuse a box for two entries. Two bubbles side by side get two boxes.
- Skip stand-alone sound effects, page numbers, watermarks, credits and empty art.
- Keep short exclamations or SFX only when they sit inside a dialogue bubble.
- Read from the image.
- Natural ${target}, no romaji.
Output JSON only. No prose, no markdown.`;

  const budget = Math.min(32000, visionBudget(width, height) * (attempt + 1));
  const res = await timedFetch(`${settings.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${settings.apiKey}`
    },
    body: JSON.stringify({
      model: settings.model,
      temperature: 0.2,
      max_tokens: budget,
      ...reasoningParams(caps),
      ...veniceExtra(settings),
      messages: [
        { role: "system", content: system },
        {
          role: "user",
          content: [
            { type: "text", text: "Translate every text area on this page." },
            { type: "image_url", image_url: { url: image } }
          ]
        }
      ]
    })
  }, 120000);

  if (!res.ok) {
    const body = await res.text();
    if (looksLikeVisionRejection(res.status, body)) visionUnsupported.set(key, Date.now());
    throw new Error(`API ${res.status}: ${body.slice(0, 200)}`);
  }

  const data = await res.json();
  const choice = data.choices?.[0];
  const message = choice?.message;
  const truncated = choice?.finish_reason === "length";
  // Reasoning models may leave `content` empty and spend the budget on
  // `reasoning`; that text usually ends with the JSON too.
  const content = message?.content || message?.reasoning || "";
  const parsed = extractJsonArray(content);

  const found = [];
  for (const item of parsed || []) {
    const text = String(item?.text ?? "").trim();
    const box = sanitizeRegion(item?.box, width, height);
    if (!box || !text || text === "-") continue;
    found.push({ ...box, translation: text });
  }
  // Same bubble twice: keep the longer translation.
  found.sort((a, b) => b.translation.length - a.translation.length);
  const kept = [];
  for (const box of found) {
    if (kept.some((k) => iou(k, box) > 0.7)) continue;
    kept.push(box);
  }
  return { blocks: kept, retry: truncated || !parsed, truncated };
}

async function imageSize(dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);
  const size = { width: bitmap.width, height: bitmap.height };
  bitmap.close?.();
  return size;
}

async function translateImage(src, meta = {}) {
  const settings = await getSettings();
  console.log(`[mt] start ${src.slice(0, 80)}`);
  const dataUrl = src.startsWith("data:")
    ? src
    : meta.dataUrl || await fetchImageAsDataUrl(src, meta.referer);
  console.log(`[mt] data url ${Math.round(dataUrl.length / 1024)}kb`);
  const size = await imageSize(dataUrl);

  const started = Date.now();
  // Vision reads the page itself, so the local OCR pass is skipped entirely and
  // only runs when the model cannot take images or keeps returning nothing.
  if (settings.vision !== false) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const vision = await detectVision(dataUrl, size.width, size.height, settings, attempt);
        console.log(`[mt] vision attempt=${attempt} regions=${vision.blocks.length} retry=${vision.retry}`);
        if (vision.blocks.length) {
          const result = {
            width: size.width,
            height: size.height,
            blocks: vision.blocks,
            path: "vision",
            elapsed: Date.now() - started
          };
          if (settings.download) {
            void downloadTranslation({ src, dataUrl, meta, result, fontSize: settings.fontSize, cover: settings.cover === true, scale: meta.scale || 1 })
              .catch((err) => console.warn("[mt] auto download failed", err.message));
          }
          return result;
        }
        if (!vision.retry) break;
      } catch (err) {
        console.warn(`[mt] vision attempt=${attempt} failed`, err.message);
        break;
      }
    }
  }

  return translateByText(src, dataUrl, meta, started);
}

async function translateByText(src, dataUrl, meta, started = Date.now()) {
  const settings = await getSettings();
  const ocr = await ocrImage(dataUrl, { ...settings, sources: sourcesFor(settings) });
  console.log(`[mt] ocr done blocks=${ocr.blocks.length}`);
  const blocks = ocr.blocks.filter((b) => b.text.trim());
  if (!blocks.length) {
    return { width: ocr.width, height: ocr.height, blocks: [], path: "ocr", elapsed: Date.now() - started };
  }

  const translations = [];
  for (const group of chunk(blocks, 25)) {
    const lines = group.map((b) => b.text);
    try {
      translations.push(...(await translateLines(lines, settings)));
    } catch (err) {
      if (!translations.length) throw err;
      translations.push(...group.map(() => ""));
    }
  }

  const result = {
    width: ocr.width,
    height: ocr.height,
    blocks: blocks.map((b, i) => ({ ...b, translation: translations[i] || "" })),
    path: "ocr",
    elapsed: Date.now() - started
  };

  if (settings.download) {
    void downloadTranslation({ src, dataUrl, meta, result, fontSize: settings.fontSize, cover: settings.cover === true, scale: meta.scale || 1 })
      .catch((err) => console.warn("[mt] auto download failed", err.message));
  }
  return result;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target === "offscreen") return false;

  (async () => {
    switch (msg?.type) {
      case "GET_SETTINGS": {
        const settings = await getSettings();
        sendResponse({ ok: true, settings });
        break;
      }
      case "SAVE_SETTINGS": {
        const clean = {};
        for (const key of Object.keys(DEFAULTS)) {
          if (msg.settings?.[key] !== undefined) clean[key] = msg.settings[key];
        }
        await chrome.storage.local.set(clean);
        sendResponse({ ok: true });
        break;
      }
      case "OPEN_OPTIONS":
        chrome.runtime.openOptionsPage();
        sendResponse({ ok: true });
        break;
      case "TRANSLATE_IMAGE": {
        try {
          sendResponse({ ok: true, result: await translateImage(msg.src, msg.meta) });
        } catch (err) {
          sendResponse({ ok: false, error: String(err.message || err) });
        }
        break;
      }
      case "DOWNLOAD_IMAGE": {
        try {
          const settings = await getSettings();
          const result = msg.result;
          if (!result?.blocks?.length) throw new Error("Belum ada terjemahan.");
          const id = await downloadTranslation({
            src: msg.src,
            dataUrl: msg.dataUrl,
            referer: msg.referer,
            meta: msg.meta || {},
            result,
            fontSize: settings.fontSize,
            cover: settings.cover === true,
            scale: msg.scale || 1
          });
          sendResponse({ ok: true, id });
        } catch (err) {
          sendResponse({ ok: false, error: String(err.message || err) });
        }
        break;
      }
      case "TEST_API": {
        try {
          const settings = await getSettings();
          if (!settings.apiKey) throw new Error("API key belum diisi.");
          const res = await timedFetch(`${settings.baseUrl.replace(/\/$/, "")}/chat/completions`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${settings.apiKey}`
            },
            body: JSON.stringify({
              model: settings.model,
              max_tokens: 300,
              messages: [{ role: "user", content: "Reply with the single word OK." }]
            })
          });
          if (!res.ok) {
            const body = await res.text();
            throw new Error(friendlyApiError(`API ${res.status}: ${body.slice(0, 160)}`));
          }
          const data = await res.json();
          const choice = data.choices?.[0];
          const answer = choice?.message?.content || choice?.message?.reasoning || "";
          // Reasoning models may return the text in `reasoning` only.
          if (!answer.trim()) {
            throw new Error("Model tidak menghasilkan jawaban.");
          }
          sendResponse({ ok: true });
        } catch (err) {
          sendResponse({ ok: false, error: friendlyApiError(String(err.message || err)) });
        }
        break;
      }
      case "LIST_MODELS": {
        try {
          const stored = await getSettings();
          const settings = { ...stored, ...(msg.settings || {}) };
          sendResponse({ ok: true, models: await listModels(settings) });
        } catch (err) {
          sendResponse({ ok: false, error: friendlyApiError(String(err.message || err)) });
        }
        break;
      }
      default:
        sendResponse({ ok: false, error: "unknown message" });
    }
  })();

  return true;
});
