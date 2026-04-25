"use strict";

const port = browser.runtime.connect({ name: "sidebar" });
let currentTabId = null;

const elTitle = document.getElementById("page-title");
const elStatus = document.getElementById("manifest-status");
const elQuery = document.getElementById("query-input");
const elSubmit = document.getElementById("submit-btn");
const elResponse = document.getElementById("response-area");
const elSources = document.getElementById("sources");
const elSettingsToggle = document.getElementById("settings-toggle");
const elSettingsPanel = document.getElementById("settings-panel");
const elApiKey = document.getElementById("api-key-input");
const elProvider = document.getElementById("provider-select");
const elSaveSettings = document.getElementById("save-settings-btn");
const elSettingsStatus = document.getElementById("settings-status");

port.onMessage.addListener((message) => {
  if (message.type === "MANIFEST_INFO") {
    const m = message.manifest;
    if (m) {
      elTitle.textContent = m.title || "Untitled page";
      elStatus.textContent =
        message.source === "native" ? "native wasp.json" : "client-generated";
      elStatus.className = message.source === "native" ? "native" : "client";
    } else {
      elTitle.textContent = "—";
      elStatus.textContent = "No manifest";
      elStatus.className = "";
    }
  }

  if (message.type === "STREAM_TOKEN") {
    elResponse.textContent += message.token;
  }

  if (message.type === "STREAM_DONE") {
    elSubmit.disabled = false;
    renderSources(message.sources || []);
  }

  if (message.type === "SETTINGS_SAVED") {
    elSettingsStatus.textContent = "Saved.";
    setTimeout(() => {
      elSettingsStatus.textContent = "";
    }, 2000);
  }
});

function renderSources(sources) {
  elSources.innerHTML = "";
  sources.forEach(({ heading, anchor }) => {
    const item = document.createElement("div");
    item.className = "source-item";

    const label = document.createElement("span");
    label.className = "source-label";
    label.textContent = heading;

    item.appendChild(label);

    if (anchor) {
      const btn = document.createElement("button");
      btn.className = "jump-btn";
      btn.textContent = "Jump →";
      btn.addEventListener("click", () => {
        port.postMessage({ type: "HIGHLIGHT_ANCHOR", tabId: currentTabId, anchor });
      });
      item.appendChild(btn);
    }

    elSources.appendChild(item);
  });
}

function handleSubmit() {
  const query = elQuery.value.trim();
  if (!query || !currentTabId || elSubmit.disabled) return;
  elResponse.textContent = "";
  elSources.innerHTML = "";
  elSubmit.disabled = true;
  port.postMessage({ type: "QUERY", tabId: currentTabId, query });
}

elSubmit.addEventListener("click", handleSubmit);

elQuery.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    handleSubmit();
  }
});

elSettingsToggle.addEventListener("click", () => {
  elSettingsPanel.classList.toggle("open");
});

elSaveSettings.addEventListener("click", () => {
  port.postMessage({
    type: "SAVE_SETTINGS",
    apiKey: elApiKey.value.trim(),
    provider: elProvider.value,
  });
});

// Init: resolve the active tab, then connect to background
browser.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
  if (!tab) return;
  currentTabId = tab.id;
  port.postMessage({ type: "SIDEBAR_INIT", tabId: currentTabId });
  port.postMessage({ type: "GET_MANIFEST", tabId: currentTabId });
});

// Pre-fill settings from storage
browser.storage.sync.get(["apiKey", "provider"]).then(({ apiKey, provider }) => {
  if (apiKey) elApiKey.value = apiKey;
  if (provider) elProvider.value = provider;
});
