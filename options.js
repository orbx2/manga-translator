const ids = ["apiKey", "baseUrl", "model", "sourceLang", "targetLang", "fontSize", "minConfidence"];
const statusEl = document.getElementById("status");

function setStatus(text, cls = "") {
  statusEl.textContent = text;
  statusEl.className = cls;
}

async function load() {
  const { settings } = await chrome.runtime.sendMessage({ type: "GET_SETTINGS" });
  for (const id of ids) {
    if (settings[id] !== undefined) document.getElementById(id).value = settings[id];
  }
  document.getElementById("vision").checked = settings.vision !== false;
  document.getElementById("cover").checked = Boolean(settings.cover);
  document.getElementById("download").checked = Boolean(settings.download);
}

function collect() {
  const out = {};
  for (const id of ids) {
    const el = document.getElementById(id);
    out[id] = id === "fontSize" || id === "minConfidence" ? Number(el.value) : el.value.trim();
  }
  out.vision = document.getElementById("vision").checked;
  out.cover = document.getElementById("cover").checked;
  out.download = document.getElementById("download").checked;
  return out;
}

document.getElementById("save").onclick = async () => {
  await chrome.runtime.sendMessage({ type: "SAVE_SETTINGS", settings: collect() });
  setStatus("Tersimpan.", "ok");
  chrome.tabs.query({}, (tabs) => {
    for (const tab of tabs) {
      if (tab.id) chrome.tabs.sendMessage(tab.id, { type: "SETTINGS_CHANGED" }).catch(() => {});
    }
  });
};

document.getElementById("test").onclick = async () => {
  setStatus("Tes...");
  await chrome.runtime.sendMessage({ type: "SAVE_SETTINGS", settings: collect() });
  const reply = await chrome.runtime.sendMessage({ type: "TEST_API" });
  if (reply?.ok) setStatus("API OK.", "ok");
  else setStatus(`Gagal: ${reply?.error || "tidak diketahui"}`, "err");
};

load();
