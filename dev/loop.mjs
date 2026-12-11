// Regression loop for "translation landing outside the bubble".
// Runs the real detection prompt against a real page image, prints box geometry
// and writes an overlay page to look at.
// RED when a box is a thin band (aspect > 8) or fewer than 3 regions come back.
//
//   TORII_KEY=sk-... node dev/loop.mjs dev/page.webp
//
// Fetch a page image once from a reader (right click, Save image) and pass it in.
import fs from "node:fs";

const KEY = process.env.TORII_KEY;
const BASE_URL = (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
const MODEL = process.env.OPENAI_MODEL || "gpt-4o-mini";
const IMG = process.argv[2];
if (!KEY || !IMG) {
  console.log("usage: TORII_KEY=sk-... node dev/loop.mjs <image>");
  process.exit(2);
}

const TARGET = "English";
const system = `You are a manga translation engine. Look at the page image.
1. Find every speech bubble, caption box and text area that holds dialogue or narration.
2. Read the source text in it.
3. Translate it to ${TARGET}.
Return ONLY a JSON array, one object per text area:
[{"text":"<${TARGET} translation>","box":[x0,y0,x1,y1]}]
box = tight rectangle around the source TEXT inside that bubble, normalized 0..1 of the whole image, x0<x1 and y0<y1.
Rules:
- Boxes must sit on the text itself, not on the whole bubble and not on the artwork.
- Never reuse a box for two entries. Two bubbles side by side get two boxes.
- Skip sound effects, page numbers, watermarks and empty art.
- Read from the image.
- Natural ${TARGET}, no romaji. Keep exclamations and onomatopoeia as sounds.
Output JSON only. No prose, no markdown.`;

const bytes = fs.readFileSync(IMG);
const mime = IMG.endsWith(".webp") ? "image/webp" : IMG.endsWith(".png") ? "image/png" : "image/jpeg";
const dataUrl = `data:${mime};base64,${bytes.toString("base64")}`;

const t0 = Date.now();
const res = await fetch(`${BASE_URL}/chat/completions`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` },
  body: JSON.stringify({
    model: MODEL,
    temperature: 0.2,
    max_tokens: 4000,
    reasoning_effort: "low",
    messages: [
      { role: "system", content: system },
      { role: "user", content: [
        { type: "text", text: "Translate every text area on this page." },
        { type: "image_url", image_url: { url: dataUrl } }
      ] }
    ]
  })
});

if (!res.ok) {
  console.log("HTTP", res.status, (await res.text()).slice(0, 300));
  process.exit(2);
}
const json = await res.json();
const msg = json.choices?.[0]?.message;
const content = msg?.content || msg?.reasoning || "";
const m = content.match(/\[[\s\S]*\]/);
const arr = m ? JSON.parse(m[0]) : null;
console.log("latency", Date.now() - t0, "ms; raw length", content.length);
if (!arr) {
  console.log("NO JSON:", content.slice(0, 300));
  process.exit(2);
}

const items = [];
for (const it of arr) {
  const b = it?.box;
  if (!Array.isArray(b) || b.length !== 4) continue;
  const [x0, y0, x1, y1] = b.map(Number);
  if (![x0, y0, x1, y1].every(Number.isFinite)) continue;
  const w = Math.abs(x1 - x0), h = Math.abs(y1 - y0);
  if (w <= 0 || h <= 0) continue;
  // Same padding the extension applies, so the overlay shows real coverage.
  const pad = 0.3 * Math.max(w, h);
  const ax0 = Math.max(0, Math.min(x0, x1) - pad);
  const ay0 = Math.max(0, Math.min(y0, y1) - pad);
  const ax1 = Math.min(1, Math.max(x0, x1) + pad);
  const ay1 = Math.min(1, Math.max(y0, y1) + pad);
  items.push({
    text: String(it.text || ""),
    x0: ax0, y0: ay0, x1: ax1, y1: ay1,
    w: ax1 - ax0, h: ay1 - ay0,
    aspect: Math.max(w / h, h / w)
  });
}

console.log(`\nregions=${items.length}`);
console.log("aspect  w x h        box");
for (const it of items) {
  console.log(
    it.aspect.toFixed(1).padStart(6),
    `${it.w.toFixed(3)}x${it.h.toFixed(3)}`.padEnd(12),
    `[${it.x0.toFixed(3)},${it.y0.toFixed(3)},${it.x1.toFixed(3)},${it.y1.toFixed(3)}]`,
    JSON.stringify(it.text.slice(0, 45))
  );
}

const html = `<!doctype html><meta charset="utf-8"><style>
body{margin:0;background:#111} #wrap{position:relative;width:900px}
img{width:900px;display:block}
.b{position:absolute;border:1px dashed #e11;transform:translate(-50%,-50%);
  background:#fffc;color:#000;padding:3px;display:flex;align-items:flex-start;
  justify-content:center;text-align:center;box-sizing:border-box;overflow:hidden;
  font:12px/1.12 system-ui,sans-serif}
</style><div id="wrap"><img src="${dataUrl}">${items.map((it) => {
  const cx = ((it.x0 + it.x1) / 2) * 100;
  const cy = ((it.y0 + it.y1) / 2) * 100;
  return `<div class="b" style="left:${cx}%;top:${cy}%;max-width:${it.w * 100}%;max-height:${it.h * 100}%"><span>${it.text.replace(/</g, "&lt;")}</span></div>`;
}).join("")}</div>`;
fs.writeFileSync("boxes.html", html);
console.log("\nwrote boxes.html");

const maxArea = items.reduce((a, b) => Math.max(a, b.w * b.h), 0);
const worst = items.reduce((a, b) => Math.max(a, b.aspect), 0);
const bad = items.filter((i) => i.aspect > 8);
const ok = items.length >= 3 && bad.length === 0 && maxArea < 0.25;
console.log(`\nworst aspect ${worst.toFixed(1)}; max area ${maxArea.toFixed(3)}; bands=${bad.length} -> ${ok ? "GREEN" : "RED"}`);
process.exit(ok ? 0 : 1);
