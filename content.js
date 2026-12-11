(() => {
  // Re-injecting the script (after an extension reload) leaves the previous
  // listeners in place. A generation token makes only the newest one act.
  const gen = (window.__mtGen = (window.__mtGen || 0) + 1);
  const current = () => gen === window.__mtGen;

  const HOST_ID = "mt-panel-host";
  const OVERLAY_CLASS = "mt-overlay";
  const BTN_CLASS = "mt-img-btn";

  let settings = null;
  let host = location.hostname;
  let active = false;
  let panelHost = null;
  let panelRoot = null;
  let hoveredImg = null;
  let hoverTimer = null;
  let badge = null;
  const state = new WeakMap();

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!current()) return false;
    let found;
    switch (msg?.type) {
      case "TRANSLATE_SRC":
        found = findImageBySrc(msg.src);
        if (found) translateImage(found, { force: true });
        else toast("Gambar tidak ditemukan di halaman ini.");
        break;
      case "TRANSLATE_HOVERED":
        if (hoveredImg) translateImage(hoveredImg, { force: true });
        break;
      case "TRANSLATE_ALL":
        translateAll();
        break;
      case "TRANSLATE_VIEWPORT":
        translateViewport();
        break;
      case "CLEAR_OVERLAYS":
        clearOverlays();
        break;
      case "REOPEN_SRC":
        translateViewport();
        break;
      case "SETTINGS_CHANGED":
        loadSettings();
        break;
      case "PING":
        break;
      default:
        sendResponse({ ok: false, error: "unknown" });
        return false;
    }
    sendResponse({ ok: true, busy: true, count: bigImages().length, found: found ? true : undefined });
    return false;
  });

  async function loadSettings() {
    const reply = await chrome.runtime.sendMessage({ type: "GET_SETTINGS" });
    settings = reply?.settings || null;
    if (!settings) return;
    active = settings.sites?.[host] ?? settings.enabledDefault;
    renderPanel();
    if (active && settings.autoRun) observeImages();
  }

  /* ---------- panel ---------- */

  function mountPanel() {
    if (panelHost) return;
    document.getElementById(HOST_ID)?.remove();
    panelHost = document.createElement("div");
    panelHost.id = HOST_ID;
    // Inline as well as content.css: after an extension reload the old page keeps
    // running, and the old stylesheet is already gone, which drops the panel
    // below the fixed-height body where nobody sees it.
    Object.assign(panelHost.style, {
      position: "fixed",
      right: "18px",
      bottom: "18px",
      zIndex: "2147483646",
      fontFamily: "system-ui, sans-serif"
    });
    panelRoot = panelHost.attachShadow({ mode: "open" });
    panelRoot.innerHTML = `
      <style>
        .box { display:flex; align-items:center; gap:6px; background:#151a22; color:#e8eaf0;
          border-radius:999px; padding:6px 8px 6px 12px; box-shadow:0 4px 18px #0007;
          border:1px solid #2b3240; font: 12px/1.2 system-ui, sans-serif; }
        button { all: unset; cursor:pointer; padding:6px 10px; border-radius:999px;
          background:#ffffff14; font: 600 12px/1 system-ui, sans-serif; color:#e8eaf0; }
        button:hover { background:#ffffff2a; }
        button.on { background:#2f6df6; color:#fff; }
        .dot { width:8px; height:8px; border-radius:50%; background:#f59e0b; }
        .dot.ok { background:#24b47e; }
        .dot.off { background:#ef4444; }
        #toast { max-width:260px; margin-top:8px; background:#7f1d1d; color:#fff;
          padding:8px 12px; border-radius:10px; font:12px/1.35 system-ui,sans-serif; }
      </style>
      <div class="box">
        <span class="dot" id="dot"></span>
        <button id="once" title="Terjemahkan gambar yang terlihat">Gambar</button>
        <button id="all" title="Terjemahkan semua gambar halaman">Halaman</button>
        <button id="down" title="Unduh gambar terjemahan yang terlihat">Unduh</button>
        <button id="clean" title="Hapus overlay">×</button>
      </div>`;
    document.documentElement.appendChild(panelHost);
    panelRoot.getElementById("once").onclick = translateViewport;
    panelRoot.getElementById("all").onclick = translateAll;
    panelRoot.getElementById("down").onclick = downloadVisible;
    panelRoot.getElementById("clean").onclick = clearOverlays;
    updateDot();
  }

  function updateDot() {
    if (!panelRoot || !settings) return;
    const dot = panelRoot.getElementById("dot");
    const ready = Boolean(settings.apiKey);
    dot.className = `dot ${ready ? (active ? "ok" : "") : "off"}`;
  }

  function renderPanel() {
    if (!settings) return;
    mountPanel();
    updateDot();
  }

  function toast(text, ms = 4000) {
    if (!panelRoot) return;
    let el = panelRoot.getElementById("toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "toast";
      panelRoot.appendChild(el);
    }
    el.textContent = text;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.remove(), ms);
  }

  /* ---------- overlay registry ---------- */

  // The page owns the image layout, so overlays live in a body-level layer and
  // are pinned to the image rect. Readers replace the <img> node when a page
  // leaves and re-enters the viewport, so overlays are re-bound by src instead of
  // being translated again.
  const overlays = new Set(); // { img, overlay }
  const bySrc = new Map(); // src -> [rec]

  function overlaysFor(img) {
    const out = [];
    for (const rec of overlays) if (rec.img === img) out.push(rec);
    return out;
  }

  function attachOverlay(rec) {
    if (rec.overlay.isConnected) return;
    document.body.appendChild(rec.overlay);
  }

  function registerOverlay(img) {
    const src = getSrc(img);
    const overlay = document.createElement("div");
    overlay.className = OVERLAY_CLASS;
    overlay.title = "Klik: sembunyikan/tampilkan. Klik kanan: hapus.";
    overlay.dataset.for = src;
    document.body.appendChild(overlay);
    syncOverlay(overlay, img);

    const rec = { img, overlay };
    overlays.add(rec);
    const list = bySrc.get(src) || [];
    list.push(rec);
    bySrc.set(src, list);

    state.set(img, { overlay, busy: true });
    overlay.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      overlay.classList.toggle("hidden");
    });
    overlay.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropOverlay(img);
    });
    return rec;
  }

  function dropOverlay(img) {
    for (const rec of overlaysFor(img)) {
      rec.overlay.remove();
      overlays.delete(rec);
      const list = bySrc.get(rec.overlay.dataset.for);
      if (list) {
        const at = list.indexOf(rec);
        if (at >= 0) list.splice(at, 1);
        if (!list.length) bySrc.delete(rec.overlay.dataset.for);
      }
    }
    state.delete(img);
    if (badge?._img === img) badge.classList.remove("on");
  }

  // The page swapped the <img> element (infinite-scroll readers do this), or the
  // overlay got dropped with its old subtree. Re-bind by src so a page scrolled
  // back to keeps its translation instead of translating again.
  function adoptOverlays() {
    if (!bySrc.size) return;
    const candidates = new Map(); // src -> [img] with that src, not yet bound
    for (const img of document.images) {
      const src = getSrc(img);
      if (!src || state.has(img) || !bySrc.has(src)) continue;
      const list = candidates.get(src) || [];
      list.push(img);
      candidates.set(src, list);
    }
    if (!candidates.size) return;
    for (const [src, imgs] of candidates) {
      for (const rec of bySrc.get(src) || []) {
        if (rec.img.isConnected) continue;
        const img = imgs.find((i) => !state.has(i));
        if (!img) break;
        state.delete(rec.img);
        rec.img = img;
        state.set(img, { overlay: rec.overlay, busy: false });
        syncOverlay(rec.overlay, img);
      }
    }
  }

  /* ---------- badge ---------- */

  function injectStyle() {
    if (document.getElementById("mt-style")) return;
    const style = document.createElement("style");
    style.id = "mt-style";
    style.textContent = `
      .${BTN_CLASS} { position: fixed !important; z-index: 2147483645 !important;
        width: 26px !important; height: 26px !important; border-radius: 50% !important;
        border: none !important; background: #2f6df6 !important; color: #fff !important;
        font: 700 12px/1 system-ui, sans-serif !important; cursor: pointer !important;
        box-shadow: 0 2px 10px #0007 !important; display: grid !important; place-items: center !important;
        padding: 0 !important; }
      .${BTN_CLASS}.on { background: #24b47e !important; }
      .${OVERLAY_CLASS} { position: fixed !important;
        z-index: 2147483644 !important; overflow: hidden !important; cursor: pointer !important; }
      .${OVERLAY_CLASS}.hidden .mt-box { opacity: 0 !important; }
      .mt-box { position: absolute !important; background: #fffffff2 !important; color: #000 !important;
        border: 1px solid #00000022 !important; border-radius: 3px !important;
        transform: translate(-50%, -50%) !important; width: max-content !important;
        display: flex !important; align-items: flex-start !important; justify-content: center !important;
        text-align: center !important; padding: 3px !important; overflow: hidden !important;
        font-family: "Segoe UI", system-ui, sans-serif !important; line-height: 1.12 !important;
        box-sizing: border-box !important; transition: opacity .12s; }
      .mt-box span { display: block !important; max-width: 100% !important; word-break: break-word !important; }
      .mt-box.cover { transform: none !important; }
      .mt-box.loading { background: #ffffffdd !important; }
      .mt-save { position: absolute !important; top: 6px !important; right: 6px !important;
        width: 24px !important; height: 24px !important; border-radius: 50% !important;
        border: none !important; background: #2f6df6 !important; color: #fff !important;
        font: 700 13px/1 system-ui, sans-serif !important; cursor: pointer !important;
        display: grid !important; place-items: center !important; padding: 0 !important;
        box-shadow: 0 2px 8px #0007 !important; z-index: 2 !important; }
      .mt-save:hover { background: #1d55cc !important; }
      .mt-spin { width: 14px !important; height: 14px !important; border-radius: 50% !important;
        border: 2px solid #2f6df6 !important; border-top-color: transparent !important;
        animation: mt-spin .7s linear infinite !important; }
      @keyframes mt-spin { to { transform: rotate(360deg) !important; } }
    `;
    document.documentElement.appendChild(style);
  }

  function showBadge(img) {
    injectStyle();
    const rect = img.getBoundingClientRect();
    if (rect.width < 120 || rect.height < 120) return hideBadge();
    if (!badge) {
      badge = document.createElement("button");
      badge.className = BTN_CLASS;
      badge.textContent = "翻";
      badge.title = "Klik: terjemahkan / sembunyikan. Klik kanan: hapus. (Alt+Shift+Z)";
      badge.addEventListener("mouseenter", () => clearTimeout(hoverTimer));
      badge.addEventListener("mouseleave", () => hideBadge());
      badge.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const target = badge._img;
        if (!target) return;
        const entry = state.get(target);
        if (!entry) {
          badge.classList.remove("on");
          translateImage(target, { force: true });
          return;
        }
        const hidden = entry.overlay.classList.toggle("hidden");
        badge.classList.toggle("on", !hidden);
      });
      badge.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const target = badge._img;
        if (!target) return;
        dropOverlay(target);
        badge.classList.remove("on");
      });
      document.documentElement.appendChild(badge);
    }
    badge._img = img;
    const entry = state.get(img);
    badge.classList.toggle("on", Boolean(entry) && !entry.overlay.classList.contains("hidden"));
    placeBadge();
  }

  function placeBadge() {
    const img = badge?._img;
    if (!img) return;
    const rect = img.getBoundingClientRect();
    badge.style.top = `${rect.top + 8}px`;
    badge.style.left = `${rect.left + 8}px`;
  }

  function hideBadge() {
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => {
      badge?.remove();
      badge = null;
    }, 250);
  }

  document.addEventListener(
    "mouseover",
    (e) => {
      const el = e.target;
      if (!(el instanceof HTMLImageElement)) return;
      hoveredImg = el;
      if (settings) showBadge(el);
    },
    true
  );

  document.addEventListener(
    "mouseout",
    (e) => {
      if (e.target instanceof HTMLImageElement) hideBadge();
    },
    true
  );

  /* ---------- overlays ---------- */

  // The page owns the image layout. Wrapping the <img> in a span makes rules
  // like `img { width:100% }` resolve against the shrink-wrapped wrapper, which
  // zooms the picture and breaks every percentage box. So the overlay is a
  // viewport-fixed node pinned to the image rect and re-pinned on scroll.

  function syncOverlay(overlay, img) {
    const rect = img.getBoundingClientRect();
    overlay.style.setProperty("left", `${rect.left}px`, "important");
    overlay.style.setProperty("top", `${rect.top}px`, "important");
    overlay.style.setProperty("width", `${rect.width}px`, "important");
    overlay.style.setProperty("height", `${rect.height}px`, "important");
  }

  // One pass over the registry: re-bind replaced images, detach what is far
  // away, re-attach what came back, re-pin what is visible.
  function syncAll() {
    adoptOverlays();
    for (const rec of overlays) {
      const rect = rec.img.getBoundingClientRect();
      const near = rec.img.isConnected &&
        rect.bottom > -300 && rect.top < window.innerHeight + 300;
      if (!near) {
        if (rec.overlay.isConnected) rec.overlay.remove();
        continue;
      }
      if (!rec.overlay.isConnected) attachOverlay(rec);
      syncOverlay(rec.overlay, rec.img);
    }
    placeBadge();
  }

  window.addEventListener("scroll", syncAll, { capture: true, passive: true });
  window.addEventListener("resize", syncAll);


  function getSrc(img) {
    return img.currentSrc || img.src || img.dataset?.src || "";
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  // Some image CDNs answer 404 to the service worker because its fetch has
  // no Referer. Fetching here uses the page's referrer, which those hosts accept.
  // The bytes are normally still in the HTTP cache, so this is cheap.
  async function captureImage(src) {
    if (src.startsWith("data:")) return { dataUrl: src };
    try {
      const res = await fetch(src, { credentials: "omit", cache: "force-cache" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      if (!blob.size) throw new Error("empty image");
      return { dataUrl: await blobToDataUrl(blob) };
    } catch (err) {
      console.warn("[mt] image capture failed, background will retry", err?.message);
      return { dataUrl: "" };
    }
  }

  async function translateImage(img, opts = {}) {
    const src = getSrc(img);
    if (!src || src.startsWith("chrome-extension://")) return;
    if (!settings?.apiKey) return toast("API key belum diisi.");

    const existing = state.get(img);
    if (existing && !opts.force) return existing.overlay.classList.toggle("hidden");
    if (existing?.busy) return;
    if (existing) dropOverlay(img);

    injectStyle();
    const rec = registerOverlay(img);
    if (!rec) return;
    const overlay = rec.overlay;
    const loading = document.createElement("div");
    loading.className = "mt-box loading";
    loading.style.cssText = "left:13px;top:13px;width:26px;height:26px;";
    loading.innerHTML = '<div class="mt-spin"></div>';
    overlay.appendChild(loading);
    syncOverlay(overlay, img);

    try {
      const captured = await captureImage(src);
      const reply = await chrome.runtime.sendMessage({
        type: "TRANSLATE_IMAGE",
        src,
        meta: {
          host,
          title: document.title.slice(0, 80),
          referer: location.href,
          dataUrl: captured.dataUrl,
          scale: img.naturalWidth / Math.max(1, img.getBoundingClientRect().width)
        }
      });
      if (!reply?.ok) throw new Error(reply?.error || "gagal");
      const result = reply.result || {};
      rec.result = result;
      rec.sourceDataUrl = captured.dataUrl;
      overlay.querySelectorAll(".mt-box").forEach((n) => n.remove());
      syncOverlay(overlay, img);
      renderBlocks(overlay, result, settings);
      addSaveButton(overlay, rec);
      overlay.dataset.path = result.path || "";
      console.log(`[mt] ${result.path || "?"} ${result.elapsed || 0}ms`);
      if (result.path === "ocr") toast(`Jalur OCR (vision gagal), ${(result.elapsed / 1000 || 0).toFixed(1)}s`);
      if (badge?._img === img) {
        badge.classList.add("on");
        placeBadge();
      }
    } catch (err) {
      dropOverlay(img);
      toast(String(err.message || err).slice(0, 160));
    } finally {
      const current = state.get(img);
      if (current) current.busy = false;
    }
  }

  function renderBlocks(overlay, result, cfg) {
    overlay.querySelectorAll(".mt-box").forEach((n) => n.remove());
    const overlayRect = overlay.getBoundingClientRect();
    const cover = cfg.cover === true;
    for (const block of result.blocks) {
      if (!block.translation || block.translation === "-") continue;
      // Guard against a stray zero dimension that would collapse to NaN/Infinity.
      if (!result.width || !result.height) continue;

      const wPct = (block.w / result.width) * 100;
      const hPct = (block.h / result.height) * 100;

      const box = document.createElement("div");
      box.className = "mt-box";
      box.title = block.text || block.translation;
      box.dataset.src = block.text || "";
      if (cover) {
        // Hide the original text completely: paint the whole detected region.
        box.classList.add("cover");
        box.style.setProperty("left", `${(block.x / result.width) * 100}%`, "important");
        box.style.setProperty("top", `${(block.y / result.height) * 100}%`, "important");
        box.style.setProperty("width", `${wPct}%`, "important");
        box.style.setProperty("height", `${hPct}%`, "important");
      } else {
        // Shrink-wrap the text and centre it on the region: less art covered.
        box.style.left = `${((block.x + block.w / 2) / result.width) * 100}%`;
        box.style.top = `${((block.y + block.h / 2) / result.height) * 100}%`;
        box.style.maxWidth = `${wPct}%`;
        box.style.maxHeight = `${hPct}%`;
      }
      const span = document.createElement("span");
      span.textContent = block.translation;
      box.appendChild(span);
      overlay.appendChild(box);
      fitText(span, (wPct / 100) * overlayRect.width, (hPct / 100) * overlayRect.height, cfg);
    }
  }

  function fitText(span, maxW, maxH, cfg) {
    const boxW = Math.max(24, maxW - 8);
    const boxH = Math.max(16, maxH - 8);
    // Width is capped by max-width, so only the height can overflow; grow the
    // text as large as the region allows, then shrink until it fits vertically.
    const start = Math.max(7, Math.min(cfg.fontSize, Math.round(Math.min(boxH / 2, boxW / 3))));
    for (let size = start; size >= 7; size--) {
      span.style.fontSize = `${size}px`;
      if (span.scrollHeight <= boxH) break;
    }
  }

  function bigImages() {
    return [...document.images].filter((img) => {
      const rect = img.getBoundingClientRect();
      return rect.width >= 250 && rect.height >= 250;
    });
  }

  async function translateList(images) {
    let index = 0;
    // Reasoning models queue per provider; a second lane only adds wait there.
    const lanes = settings?.vision === false ? 2 : 1;
    await Promise.all(
      Array.from({ length: lanes }, async () => {
        while (index < images.length) {
          const img = images[index++];
          if (!state.has(img)) await translateImage(img);
        }
      })
    );
  }

  function translateViewport() {
    const visible = bigImages().filter((img) => {
      const rect = img.getBoundingClientRect();
      return rect.bottom > -200 && rect.top < window.innerHeight + 200;
    });
    translateList(visible);
  }

  function translateAll() {
    translateList(bigImages());
  }

  async function downloadRec(rec) {
    if (!rec.result?.blocks?.length) return false;
    const reply = await chrome.runtime.sendMessage({
      type: "DOWNLOAD_IMAGE",
      src: getSrc(rec.img),
      referer: location.href,
      dataUrl: rec.sourceDataUrl || "",
      meta: { host, title: document.title.slice(0, 80) },
      scale: rec.img.naturalWidth / Math.max(1, rec.img.getBoundingClientRect().width),
      result: rec.result
    }).catch((err) => ({ ok: false, error: err?.message }));
    if (!reply?.ok) toast(String(reply?.error || "Unduh gagal").slice(0, 160));
    return Boolean(reply?.ok);
  }

  function addSaveButton(overlay, rec) {
    overlay.querySelector(".mt-save")?.remove();
    const save = document.createElement("button");
    save.className = "mt-save";
    save.textContent = "↓";
    save.title = "Unduh gambar terjemahan";
    save.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      save.disabled = true;
      downloadRec(rec).finally(() => {
        save.disabled = false;
      });
    });
    overlay.appendChild(save);
  }

  async function downloadVisible() {
    const recs = [...overlays].filter((rec) => {
      const rect = rec.img.getBoundingClientRect();
      return rec.result?.blocks?.length &&
        rect.bottom > -200 && rect.top < window.innerHeight + 200;
    });
    if (!recs.length) return toast("Belum ada terjemahan untuk diunduh.");

    toast(`Mengunduh ${recs.length} gambar...`, 8000);
    let done = 0;
    for (const rec of recs) {
      if (await downloadRec(rec)) done++;
    }
    toast(done === recs.length ? `${done} gambar diunduh.` : `${done}/${recs.length} gambar diunduh.`);
  }

  function clearOverlays() {
    for (const rec of [...overlays]) dropOverlay(rec.img);
  }

  function findImageBySrc(src) {
    if (!src) return null;
    return [...document.images].find((i) => (i.currentSrc || i.src) === src || i.src === src) || null;
  }

  let observer = null;
  function observeImages() {
    if (observer) return;
    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          adoptOverlays();
          if (!state.has(entry.target)) translateImage(entry.target);
        }
      },
      { rootMargin: "300px" }
    );
    const scan = () => {
      for (const img of bigImages()) if (!state.has(img)) observer.observe(img);
    };
    scan();
    new MutationObserver(scan).observe(document.body, { childList: true, subtree: true });
  }

  // Always on, auto mode or not: re-bind overlays to replaced <img> nodes so a
  // page scrolled back to keeps its translations.
  let syncing = false;
  const keepAlive = () => {
    if (syncing) return;
    syncing = true;
    syncAll();
    syncing = false;
  };
  new MutationObserver(keepAlive).observe(document.documentElement, { childList: true, subtree: true });

  loadSettings();
})();
