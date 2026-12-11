const LANGS = [
  { id: "ja", label: "Japanese", vertical: false },
  { id: "ja_vert", label: "Japanese vertical", vertical: true },
  { id: "zh", label: "Chinese (simplified)" },
  { id: "ko", label: "Korean" },
  { id: "en", label: "English" }
];

let settings = null;
let activeTab = null;
let host = "";

const $ = (id) => document.getElementById(id);

function status(el, text, cls = "") {
  el.textContent = text;
  el.className = `status ${cls}`;
}

async function load() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTab = tab;
  try {
    host = new URL(tab?.url || "").hostname;
  } catch {
    host = "";
  }
  $("siteHost").textContent = host || "halaman ini";

  const reply = await chrome.runtime.sendMessage({ type: "GET_SETTINGS" });
  settings = reply.settings;
  applyTheme();
  fillForm();
  renderLangs();
  renderPresets();
  ensureContentScript();
}

function applyTheme() {
  document.body.classList.toggle("light", settings.theme === "light");
}

function fillForm() {
  $("baseUrl").value = settings.baseUrl || "";
  $("model").value = settings.model || "";
  $("apiKey").value = settings.apiKey || "";
  $("targetLang").value = settings.targetLang || "English";
  $("sourceLang").value = settings.sourceLang || "auto";
  $("fontSize").value = settings.fontSize;
  $("minConfidence").value = settings.minConfidence;
  $("maxSide").value = settings.maxSide;
  $("autoSwitch").classList.toggle("on", Boolean(settings.autoRun));
  $("allSwitch").classList.toggle("on", Boolean(settings.enabledDefault));
  $("visionSwitch").classList.toggle("on", settings.vision !== false);
  $("coverSwitch").classList.toggle("on", Boolean(settings.cover));
  $("downloadSwitch").classList.toggle("on", Boolean(settings.download));
  $("siteSwitch").classList.toggle("on", settings.sites?.[host] ?? false);
  $("siteLabel").textContent = "Aktifkan di halaman ini";
}

function renderLangs() {
  const grid = $("langGrid");
  grid.innerHTML = "";
  for (const lang of LANGS) {
    const label = document.createElement("label");
    label.className = "check";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = lang.id;
    input.checked = (settings.sources || []).includes(lang.id);
    input.addEventListener("change", saveSources);
    label.append(input, document.createTextNode(lang.label));
    grid.appendChild(label);
  }
}

function currentSources() {
  return [...$("langGrid").querySelectorAll("input:checked")].map((i) => i.value);
}

async function saveSources() {
  const sources = currentSources();
  if (!sources.length) {
    status($("testStatus"), "Minimal satu bahasa sumber.", "err");
  }
  settings.sources = sources;
  await chrome.runtime.sendMessage({ type: "SAVE_SETTINGS", settings: { sources } });
}

function formSettings() {
  return {
    baseUrl: $("baseUrl").value.trim(),
    model: $("model").value.trim(),
    apiKey: $("apiKey").value.trim(),
    targetLang: $("targetLang").value,
    sourceLang: $("sourceLang").value,
    autoRun: settings.autoRun,
    enabledDefault: settings.enabledDefault,
    vision: settings.vision !== false,
    cover: Boolean(settings.cover),
    download: Boolean(settings.download),
    fontSize: Number($("fontSize").value),
    minConfidence: Number($("minConfidence").value),
    maxSide: Number($("maxSide").value),
    sources: settings.sources,
    theme: settings.theme
  };
}

async function saveForm(extra = {}) {
  const payload = { ...formSettings(), ...extra };
  await chrome.runtime.sendMessage({ type: "SAVE_SETTINGS", settings: payload });
  settings = { ...settings, ...payload };
  notifyTabs();
}

async function notifyTabs() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  const reply = await chrome.tabs.sendMessage(tab.id, { type: "SETTINGS_CHANGED" }).catch(() => null);
  if (reply) return;
  const ok = await ensureContentScript();
  status(
    $("runStatus"),
    ok ? "Script dipasang ulang di halaman ini." : "Halaman ini belum punya content script. Muat ulang halaman (F5).",
    ok ? "ok" : "err"
  );
}

/* presets */
function renderPresets() {
  const select = $("preset");
  select.innerHTML = '<option value="">Tidak ada</option>';
  for (const p of settings.presets || []) {
    const option = document.createElement("option");
    option.value = p.name;
    option.textContent = p.name;
    select.appendChild(option);
  }
}

$("presetAdd").onclick = async () => {
  const name = prompt("Nama preset:", settings.model || "preset");
  if (!name) return;
  const presets = (settings.presets || []).filter((p) => p.name !== name);
  presets.push({ name, ...formSettings() });
  settings.presets = presets;
  await chrome.runtime.sendMessage({ type: "SAVE_SETTINGS", settings: { presets } });
  renderPresets();
  status($("testStatus"), `Preset "${name}" dibuat.`, "ok");
};

$("presetSave").onclick = async () => {
  const name = $("preset").value;
  if (!name) return status($("testStatus"), "Pilih preset dulu.", "err");
  const presets = (settings.presets || []).map((p) => (p.name === name ? { name, ...formSettings() } : p));
  settings.presets = presets;
  await chrome.runtime.sendMessage({ type: "SAVE_SETTINGS", settings: { presets } });
  status($("testStatus"), `Preset "${name}" diperbarui.`, "ok");
};

$("presetClear").onclick = async () => {
  const name = $("preset").value;
  if (!name) return;
  const presets = (settings.presets || []).filter((p) => p.name !== name);
  settings.presets = presets;
  await chrome.runtime.sendMessage({ type: "SAVE_SETTINGS", settings: { presets } });
  renderPresets();
};

$("preset").onchange = () => {
  const name = $("preset").value;
  const preset = (settings.presets || []).find((p) => p.name === name);
  if (!preset) return;
  $("baseUrl").value = preset.baseUrl || "";
  $("model").value = preset.model || "";
  $("apiKey").value = preset.apiKey || "";
  saveForm();
};

/* switches */
$("siteSwitch").onclick = async () => {
  const value = !(settings.sites?.[host] ?? false);
  settings.sites = { ...(settings.sites || {}), [host]: value };
  $("siteSwitch").classList.toggle("on", value);
  await chrome.runtime.sendMessage({ type: "SAVE_SETTINGS", settings: { sites: settings.sites } });
  notifyTabs();
};

$("autoSwitch").onclick = async () => {
  settings.autoRun = !settings.autoRun;
  $("autoSwitch").classList.toggle("on", settings.autoRun);
  await saveForm();
};

$("allSwitch").onclick = async () => {
  settings.enabledDefault = !settings.enabledDefault;
  $("allSwitch").classList.toggle("on", settings.enabledDefault);
  await saveForm();
};

$("downloadSwitch").onclick = async () => {
  settings.download = !settings.download;
  $("downloadSwitch").classList.toggle("on", settings.download);
  await saveForm();
};

$("visionSwitch").onclick = async () => {
  settings.vision = settings.vision === false;
  $("visionSwitch").classList.toggle("on", settings.vision);
  await saveForm();
};

$("coverSwitch").onclick = async () => {
  settings.cover = !settings.cover;
  $("coverSwitch").classList.toggle("on", settings.cover);
  await saveForm();
};

$("theme").onclick = async () => {
  settings.theme = settings.theme === "light" ? "dark" : "light";
  applyTheme();
  await chrome.runtime.sendMessage({ type: "SAVE_SETTINGS", settings: { theme: settings.theme } });
};

/* tabs */
for (const tab of document.querySelectorAll(".tab")) {
  tab.onclick = () => {
    for (const other of document.querySelectorAll(".tab")) other.classList.toggle("active", other === tab);
    for (const page of document.querySelectorAll(".tabpage")) {
      page.classList.toggle("active", page.id === `page-${tab.dataset.tab}`);
    }
  };
}

for (const head of document.querySelectorAll(".collapse > .head")) {
  head.onclick = () => head.parentElement.classList.toggle("collapsed");
}

/* actions */
async function ensureContentScript() {
  if (!activeTab?.id) return false;
  try {
    const reply = await chrome.tabs.sendMessage(activeTab.id, { type: "PING" });
    if (reply?.ok) return true;
  } catch {
    /* not injected, or the extension was reloaded under the page */
  }
  try {
    await chrome.scripting.insertCSS({ target: { tabId: activeTab.id }, files: ["content.css"] });
    await chrome.scripting.executeScript({ target: { tabId: activeTab.id }, files: ["content.js"] });
  } catch (err) {
    console.warn("[popup] inject failed", err?.message);
    return false;
  }
  for (let i = 0; i < 10; i++) {
    try {
      const reply = await chrome.tabs.sendMessage(activeTab.id, { type: "PING" });
      if (reply?.ok) return true;
    } catch {
      /* still starting */
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  return false;
}

async function sendToTab(type, extra = {}) {
  if (!activeTab?.id) return null;
  await ensureContentScript();
  return chrome.tabs.sendMessage(activeTab.id, { type, ...extra }).catch((err) => {
    console.warn("[popup] sendToTab", type, err?.message);
    return null;
  });
}

function report(el, reply, okText) {
  if (reply) return status(el, okText, "ok");
  return status(el, "Content script tidak merespons. Muat ulang halaman (F5) lalu coba lagi.", "err");
}

$("runPage").onclick = async () => {
  status($("runStatus"), "Mulai... (beberapa detik per gambar)");
  const reply = await sendToTab("TRANSLATE_VIEWPORT");
  report($("runStatus"), reply, "Jalan. Overlay muncul di gambar yang terlihat.");
};

$("runAll").onclick = async () => {
  status($("runStatus"), "Mulai semua gambar...");
  await saveForm({ autoRun: false });
  const reply = await sendToTab("TRANSLATE_ALL");
  report($("runStatus"), reply, "Jalan. Semua gambar diproses.");
};

$("clearPage").onclick = async () => {
  await sendToTab("CLEAR_OVERLAYS");
  status($("runStatus"), "Overlay dihapus.", "ok");
};

$("test").onclick = async () => {
  status($("testStatus"), "Tes...");
  await saveForm();
  const reply = await chrome.runtime.sendMessage({ type: "TEST_API" });
  status($("testStatus"), reply?.ok ? "Koneksi OK." : `Gagal: ${reply?.error}`, reply?.ok ? "ok" : "err");
};

$("listModels").onclick = async () => {
  status($("testStatus"), "Mengambil daftar model...");
  const reply = await chrome.runtime.sendMessage({
    type: "LIST_MODELS",
    settings: { baseUrl: $("baseUrl").value.trim(), apiKey: $("apiKey").value.trim() }
  });
  if (!reply?.ok) return status($("testStatus"), `Gagal: ${reply?.error}`, "err");
  const list = $("modelList");
  list.innerHTML = "";
  for (const id of reply.models) {
    const option = document.createElement("option");
    option.value = id;
    list.appendChild(option);
  }
  status($("testStatus"), `${reply.models.length} model tersedia. Klik kolom Model.`, "ok");
};

$("saveSettings").onclick = async () => {
  await saveForm();
  status($("setStatus"), "Tersimpan.", "ok");
};

$("openOptions").onclick = () => chrome.runtime.openOptionsPage();

load();
