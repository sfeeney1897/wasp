"use strict";

let port;
let currentTabId = null;
let fullResponseText = "";

function connectPort() {
  port = browser.runtime.connect({ name: "sidebar" });
  port.onMessage.addListener(handlePortMessage);
  port.onDisconnect.addListener(() => {
    // Service worker was terminated; reconnect and re-bind to the current tab.
    connectPort();
    if (currentTabId !== null) {
      port.postMessage({ type: "SIDEBAR_INIT", tabId: currentTabId });
    }
  });
}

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

function handlePortMessage(message) {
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
    fullResponseText += message.token;
    elResponse.textContent = fullResponseText;
  }

  if (message.type === "STREAM_DONE") {
    elSubmit.disabled = false;
    renderResponseWithCitations(fullResponseText, message.sources || []);
  }

  if (message.type === "SETTINGS_SAVED") {
    elSettingsStatus.textContent = "Saved.";
    setTimeout(() => {
      elSettingsStatus.textContent = "";
    }, 2000);
  }
}

connectPort();

function renderResponseWithCitations(text, sources) {
  elSources.innerHTML = "";

  if (!sources.length) {
    elResponse.textContent = text;
    return;
  }

  // Escape the response text as HTML, then replace [N] markers with inline jump buttons.
  const escaped = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  const html = escaped.replace(/\[(\d+)\]/g, (match, num) => {
    const idx = parseInt(num, 10) - 1;
    if (idx < 0 || idx >= sources.length) return match;
    const { anchor, heading } = sources[idx];
    if (!anchor) return match;
    const safe = (heading || "").replace(/"/g, "&quot;");
    return `<button class="inline-jump" data-anchor="${anchor}" title="${safe}">[${num}]</button>`;
  });

  elResponse.innerHTML = html;

  elResponse.querySelectorAll(".inline-jump").forEach((btn) => {
    btn.addEventListener("click", () => {
      port.postMessage({ type: "HIGHLIGHT_ANCHOR", tabId: currentTabId, anchor: btn.dataset.anchor });
    });
  });
}

function handleSubmit() {
  const query = elQuery.value.trim();
  if (!query || !currentTabId || elSubmit.disabled) return;
  fullResponseText = "";
  elResponse.innerHTML = "";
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

function resetSidebarForTab(tabId) {
  currentTabId = tabId;
  fullResponseText = "";
  elTitle.textContent = "—";
  elStatus.textContent = "Loading…";
  elStatus.className = "";
  elResponse.innerHTML = "";
  elSources.innerHTML = "";
  elSubmit.disabled = false;
  port.postMessage({ type: "SIDEBAR_INIT", tabId: currentTabId });
}

// Init: resolve the active tab, then connect to background
browser.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
  if (!tab) return;
  resetSidebarForTab(tab.id);
});

// User switches to a different tab in the same window
browser.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
  const win = await browser.windows.getCurrent();
  if (win.id !== windowId) return;
  resetSidebarForTab(tabId);
});

// Current tab navigates to a new page (link click, back/forward, address bar)
browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (tabId !== currentTabId || changeInfo.status !== "complete") return;
  resetSidebarForTab(tabId);
});

// Pre-fill settings from storage
browser.storage.sync.get(["apiKey", "provider"]).then(({ apiKey, provider }) => {
  if (apiKey) elApiKey.value = apiKey;
  if (provider) elProvider.value = provider;
});
