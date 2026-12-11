const KANA = /[\u3040-\u30ff\u3400-\u9fff\uff66-\uff9f]/;

const workers = {};
const queues = {};

function base(path) {
  return chrome.runtime.getURL(path);
}

function getWorker(key, langs) {
  if (!workers[key]) {
    workers[key] = Tesseract.createWorker(langs, 1, {
      workerPath: base("vendor/worker.min.js"),
      corePath: base("vendor"),
      langPath: base("lang"),
      workerBlobURL: false,
      cacheMethod: "none",
      gzip: true
    }).catch((err) => {
      delete workers[key];
      throw err;
    });
  }
  return workers[key];
}

// One worker per (langs, psm) pair, and jobs on a worker run one at a time.
// pageSegMode is worker state, so concurrent setParameters/recognize races would
// otherwise apply the wrong psm to a running job.
async function runWorker(langs, psm, canvas) {
  const key = `${langs}|${psm}`;
  const prev = queues[key] || Promise.resolve();
  let release;
  queues[key] = new Promise((resolve) => (release = resolve));
  try {
    await prev;
    const worker = await getWorker(key, langs);
    await worker.setParameters({ tessedit_pageseg_mode: psm, preserve_interword_spaces: "1" });
    return await worker.recognize(canvas);
  } finally {
    release();
  }
}

function cleanText(text, vertical) {
  const tokens = text.split(/\s+/).filter(Boolean);
  const hasCjk = (token) => KANA.test(token);
  // Drop 1-3 letter latin noise ("rn", "l", ".__") only when it touches CJK.
  // Standalone words like "OK" or "I" survive.
  const kept = tokens.filter((token, i) => {
    if (!/^[A-Za-z]{1,3}$/.test(token)) return true;
    return !(hasCjk(tokens[i - 1] || "") || hasCjk(tokens[i + 1] || ""));
  });
  return vertical ? kept.join("").replace(/\s+/g, "") : kept.join(" ").trim();
}

function accepted(text, confidence, minConf) {
  if (confidence < minConf) return false;
  const hits = (text.match(new RegExp(KANA, "g")) || []).length;
  if (hits >= 2 && hits / text.length >= 0.4) return true;
  return confidence >= minConf + 20;
}

function unitsFrom(data, vertical, minConf) {
  const units = [];
  for (const line of data.lines || []) {
    const text = cleanText(line.text, vertical);
    if (text.length < 2 || !accepted(text, line.confidence, minConf)) continue;
    units.push({
      text,
      conf: line.confidence,
      vertical,
      bbox: {
        x: line.bbox.x0,
        y: line.bbox.y0,
        width: line.bbox.x1 - line.bbox.x0,
        height: line.bbox.y1 - line.bbox.y0
      }
    });
  }
  return units;
}

function overlap(a1, a2, b1, b2) {
  return Math.max(0, Math.min(a2, b2) - Math.max(a1, b1));
}

function overlapRatio(a, b) {
  const inter = overlap(a.x, a.x + a.width, b.x, b.x + b.width) *
    overlap(a.y, a.y + a.height, b.y, b.y + b.height);
  return inter / Math.min(a.width * a.height, b.width * b.height);
}

function dedupe(units) {
  const sorted = [...units].sort((a, b) => b.conf * b.text.length - a.conf * a.text.length);
  const keep = [];
  for (const unit of sorted) {
    if (keep.some((k) => overlapRatio(k.bbox, unit.bbox) > 0.35)) continue;
    keep.push(unit);
  }
  return keep;
}

function contains(outer, inner) {
  const cx = inner.x + inner.width / 2;
  const cy = inner.y + inner.height / 2;
  const inside = cx >= outer.x && cx <= outer.x + outer.width &&
    cy >= outer.y && cy <= outer.y + outer.height;
  return inside && inner.width * inner.height < outer.width * outer.height * 0.8;
}

// The horizontal passes (psm 6/11) read vertical text as one flat band per row
// of the page. Where the vertical pass already read a column, those bands are
// duplicates with useless geometry, so drop any horizontal unit whose center
// falls inside a vertical column.
function preferVertical(units) {
  const columns = units.filter((u) => u.vertical).map((u) => u.bbox);
  if (!columns.length) return units;
  // How much of this unit's width sits on top of detected vertical columns.
  const coverage = (bbox) => {
    let covered = 0;
    for (const column of columns) {
      if (overlap(bbox.y, bbox.y + bbox.height, column.y, column.y + column.height) <= 0) continue;
      covered += overlap(bbox.x, bbox.x + bbox.width, column.x, column.x + column.width);
    }
    return covered / bbox.width;
  };
  return units.filter((u) => u.vertical || coverage(u.bbox) < 0.5);
}

// Different passes read the same bubble at different granularity (one box for a
// whole column vs one box per glyph run). Keep the big box and drop fragments
// nested inside it, or the overlay shows the same line twice.
function pruneNested(blocks) {
  const kept = blocks.filter((block, i) => !blocks.some((other, j) =>
    j !== i &&
    other.text.length > block.text.length * 2 &&
    contains(other.bbox, block.bbox)
  ));
  // If the prune ate everything, a runaway merge produced one huge block; the
  // unpruned fragments are more useful than nothing.
  return kept.length ? kept : blocks;
}

function groupColumns(units) {
  const parent = units.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));

  for (let i = 0; i < units.length; i++) {
    for (let j = i + 1; j < units.length; j++) {
      const a = units[i].bbox;
      const b = units[j].bbox;
      const gapX = Math.max(0, Math.max(a.x, b.x) - Math.min(a.x + a.width, b.x + b.width));
      const overY = overlap(a.y, a.y + a.height, b.y, b.y + b.height);
      // Same row, side by side (horizontal text inside one bubble).
      const sideBySide = gapX < Math.max(10, 0.8 * Math.min(a.width, b.width)) &&
        overY > Math.min(a.height, b.height) * 0.6;
      // Same column, stacked (vertical text). Tesseract emits one unit per
      // character run here, so without this every glyph becomes its own box.
      const gapY = Math.max(0, Math.max(a.y, b.y) - Math.min(a.y + a.height, b.y + b.height));
      const overX = overlap(a.x, a.x + a.width, b.x, b.x + b.width);
      const stacked = gapY < Math.max(10, 0.8 * Math.min(a.height, b.height)) &&
        overX > Math.min(a.width, b.width) * 0.6;
      // A single wide detection can span two bubbles and bridge them into one
      // page-sized box. Only merge units of similar size; stray wide lines stay
      // separate and the columns keep their own boxes.
      const areaA = a.width * a.height;
      const areaB = b.width * b.height;
      const comparable = Math.max(areaA, areaB) < Math.min(areaA, areaB) * 4;
      if (comparable && (sideBySide || stacked)) parent[find(i)] = find(j);
    }
  }

  const groups = new Map();
  units.forEach((unit, i) => {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(unit);
  });

  return [...groups.values()].map((items) => {
    const x = Math.min(...items.map((i) => i.bbox.x));
    const y = Math.min(...items.map((i) => i.bbox.y));
    const x1 = Math.max(...items.map((i) => i.bbox.x + i.bbox.width));
    const y1 = Math.max(...items.map((i) => i.bbox.y + i.bbox.height));
    const vertical = y1 - y > x1 - x;
    // Reading order: top-to-bottom for columns, right-to-left for rows.
    items.sort(vertical
      ? (a, b) => a.bbox.y - b.bbox.y
      : (a, b) => b.bbox.x - a.bbox.x);
    return {
      text: items.map((i) => i.text).join(vertical ? "" : " "),
      vertical,
      bbox: { x, y, width: x1 - x, height: y1 - y }
    };
  });
}

function makeVariant(source, width, height, mode) {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.filter = "grayscale(1) contrast(1.72)";
  ctx.drawImage(source, 0, 0);

  if (mode === "binary") {
    const image = ctx.getImageData(0, 0, width, height);
    const data = image.data;
    for (let i = 0; i < data.length; i += 4) {
      const value = data[i] > 165 ? 255 : 0;
      data[i] = value;
      data[i + 1] = value;
      data[i + 2] = value;
    }
    ctx.putImageData(image, 0, 0);
  }

  return canvas;
}

async function handleOcr({ dataUrl, sources = ["ja", "ja_vert"], minConfidence = 42, maxSide = 3200 }) {
  console.log(`[mt-ocr] start sources=${sources.join(",")} maxSide=${maxSide}`);
  console.log(`[mt-ocr] fetching blob`);
  const blob = await (await fetch(dataUrl)).blob();
  console.log(`[mt-ocr] blob ${blob.size}b ${blob.type}`);
  const img = await createImageBitmap(blob);
  console.log(`[mt-ocr] decoded ${img.width}x${img.height}`);

  const scale = Math.min(3, Math.max(0.25, maxSide / Math.max(img.width, img.height)));
  const width = Math.round(img.width * scale);
  const height = Math.round(img.height * scale);
  console.log(`[mt-ocr] scale ${scale.toFixed(2)} -> ${width}x${height}`);

  const source = new OffscreenCanvas(width, height);
  source.getContext("2d").drawImage(img, 0, 0, width, height);

  const gray = makeVariant(source, width, height, "gray");
  const binary = makeVariant(source, width, height, "binary");

  const catalog = {
    ja: [
      { langs: "eng+jpn", canvas: gray, psm: "6", vertical: false },
      { langs: "eng+jpn", canvas: binary, psm: "11", vertical: false }
    ],
    ja_vert: [{ langs: "jpn_vert", canvas: binary, psm: "12", vertical: true }],
    zh: [{ langs: "chi_sim", canvas: binary, psm: "11", vertical: false }],
    ko: [{ langs: "kor", canvas: binary, psm: "11", vertical: false }],
    en: [{ langs: "eng", canvas: gray, psm: "6", vertical: false }]
  };

  const jobs = sources.flatMap((s) => catalog[s] || []);
  if (!jobs.length) jobs.push(...catalog.ja);

  const units = [];
  for (const job of jobs) {
    const t0 = Date.now();
    const { data } = await runWorker(job.langs, job.psm, job.canvas);
    console.log(`[mt-ocr] ${job.langs} psm${job.psm} ${Date.now() - t0}ms lines=${(data.lines || []).length}`);
    units.push(...unitsFrom(data, job.vertical, minConfidence));
  }
  console.log(`[mt-ocr] units=${units.length}`);

  const blocks = pruneNested(groupColumns(preferVertical(dedupe(units))))
    .filter((b) => b.bbox.width > 8 && b.bbox.height > 8 && b.text.length >= 2)
    .sort((a, b) => a.bbox.y - b.bbox.y || b.bbox.x - a.bbox.x)
    .map((b) => ({
      x: b.bbox.x / scale,
      y: b.bbox.y / scale,
      w: b.bbox.width / scale,
      h: b.bbox.height / scale,
      text: b.text
    }));

  return { width: img.width, height: img.height, blocks };
}

async function handleTest({ dataUrl, langs, psm, mode = "gray", upscale = 1, invert = false }) {
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);
  const width = Math.round(bitmap.width * upscale);
  const height = Math.round(bitmap.height * upscale);
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.filter = mode === "raw" ? "none" : "grayscale(1) contrast(1.6)";
  ctx.drawImage(bitmap, 0, 0, width, height);
  if (mode === "binary" || invert) {
    const image = ctx.getImageData(0, 0, width, height);
    const d = image.data;
    for (let i = 0; i < d.length; i += 4) {
      let v = d[i] > 165 ? 255 : 0;
      if (invert) v = 255 - v;
      d[i] = d[i + 1] = d[i + 2] = v;
    }
    ctx.putImageData(image, 0, 0);
  }
  const { data } = await runWorker(langs, psm, canvas);
  const lines = (data.lines || []).map((l) => ({
    t: l.text,
    c: Math.round(l.confidence),
    b: { x0: l.bbox.x0, y0: l.bbox.y0, x1: l.bbox.x1, y1: l.bbox.y1 }
  }));
  return { width: bitmap.width, height: bitmap.height, scale: upscale, lines };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== "offscreen") return false;
  if (msg.type === "PING") {
    sendResponse({ ok: true, pong: true });
    return false;
  }
  if (msg.type === "OCR_TEST") {
    handleTest(msg)
      .then((result) => sendResponse({ ok: true, lines: result }))
      .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
    return true;
  }
  if (msg.type === "OCR") {
    handleOcr(msg)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
    return true;
  }
  return false;
});
