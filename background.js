import { providers } from "./providers.js";

const manifests = new Map();    // tabId -> { manifest, source }
const sidebarPorts = new Map(); // tabId -> Port

const MAX_CHUNKS = 3;

function findRelevantChunks(query, manifest) {
  const tokens = query.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
  if (!tokens.length) return manifest.chunks.slice(0, 2);

  const scored = manifest.chunks.map((chunk) => {
    const haystack = chunk.heading.toLowerCase();
    const score = tokens.reduce((n, t) => n + (haystack.includes(t) ? 1 : 0), 0);
    return { chunk, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const top = scored.filter((s) => s.score > 0).slice(0, MAX_CHUNKS).map((s) => s.chunk);
  return top.length ? top : manifest.chunks.slice(0, 2);
}

async function fetchChunkContent(tabId, chunk) {
  if (!chunk.anchor) return { ...chunk, content: "" };
  try {
    const res = await browser.tabs.sendMessage(tabId, {
      type: "FETCH_CHUNK",
      anchor: chunk.anchor,
    });
    return { ...chunk, content: res.content || "" };
  } catch {
    return { ...chunk, content: "" };
  }
}

async function* streamResponseTokens(provider, apiKey, requestBody) {
  const response = await fetch(provider.endpoint, {
    method: "POST",
    headers: provider.headers(apiKey),
    body: JSON.stringify(requestBody),
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`API ${response.status}: ${err.slice(0, 200)}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop(); // keep incomplete last line
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed === "data: [DONE]") continue;
      const token = provider.parseStreamChunk(trimmed);
      if (token !== null && token !== undefined && token !== "") {
        yield token;
      }
    }
  }

  if (buffer.trim()) {
    const token = provider.parseStreamChunk(buffer.trim());
    if (token) yield token;
  }
}

// Devin uses a polling model instead of SSE streaming.
// We create a session then poll until the response is ready,
// emitting new characters as they appear to simulate streaming.
async function pollDevinSession(sessionId, apiKey, port) {
  const pollInterval = 2000;
  const maxPolls = 60;
  let polls = 0;
  let lastLength = 0;

  while (polls < maxPolls) {
    await new Promise((r) => setTimeout(r, pollInterval));
    polls++;

    try {
      const res = await fetch(`https://api.cognition.ai/v1/sessions/${sessionId}`, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
      });
      if (!res.ok) break;

      const data = await res.json();
      const text = data.structured_output?.answer || data.output || data.summary || "";

      if (text.length > lastLength) {
        const newChars = text.slice(lastLength);
        for (const ch of newChars) {
          port.postMessage({ type: "STREAM_TOKEN", token: ch });
        }
        lastLength = text.length;
      }

      const status = data.status;
      if (status === "finished" || status === "stopped" || status === "failed") break;
    } catch (e) {
      console.error("[WASP] Devin poll error:", e);
      break;
    }
  }
}

async function streamQuery(tabId, port, query) {
  let apiKey, providerName;
  try {
    ({ apiKey, provider: providerName } = await browser.storage.sync.get([
      "apiKey",
      "provider",
    ]));
  } catch {}

  providerName = providerName || "claude";
  const provider = providers[providerName];

  if (!provider) {
    port.postMessage({ type: "STREAM_TOKEN", token: `Unknown provider: ${providerName}` });
    port.postMessage({ type: "STREAM_DONE", sources: [] });
    return;
  }

  if (!apiKey && providerName !== "ollama") {
    port.postMessage({
      type: "STREAM_TOKEN",
      token: "No API key configured. Open Settings to add one.",
    });
    port.postMessage({ type: "STREAM_DONE", sources: [] });
    return;
  }

  const entry = manifests.get(tabId);
  if (!entry?.manifest) {
    port.postMessage({
      type: "STREAM_TOKEN",
      token: "No WASP manifest available for this page yet. Try reloading.",
    });
    port.postMessage({ type: "STREAM_DONE", sources: [] });
    return;
  }

  const { manifest } = entry;
  const relevantChunks = findRelevantChunks(query, manifest);
  const enrichedChunks = await Promise.all(
    relevantChunks.map((c) => fetchChunkContent(tabId, c))
  );
  const requestBody = provider.format(query, enrichedChunks, manifest);

  try {
    if (providerName === "devin") {
      const res = await fetch(provider.endpoint, {
        method: "POST",
        headers: provider.headers(apiKey),
        body: JSON.stringify(requestBody),
      });
      if (!res.ok) throw new Error(`Devin API ${res.status}: ${await res.text()}`);
      const data = await res.json();
      const sessionId = data.session_id;
      if (!sessionId) throw new Error("No session_id returned from Devin");
      await pollDevinSession(sessionId, apiKey, port);
    } else {
      for await (const token of streamResponseTokens(provider, apiKey, requestBody)) {
        port.postMessage({ type: "STREAM_TOKEN", token });
      }
    }

    port.postMessage({
      type: "STREAM_DONE",
      sources: enrichedChunks
        .filter((c) => c.anchor)
        .map((c) => ({ heading: c.heading, anchor: c.anchor })),
    });
  } catch (err) {
    port.postMessage({ type: "STREAM_TOKEN", token: `\n\nError: ${err.message}` });
    port.postMessage({ type: "STREAM_DONE", sources: [] });
  }
}

browser.runtime.onMessage.addListener((message, sender) => {
  const tabId = sender.tab?.id;
  if (!tabId) return;

  if (message.type === "MANIFEST_READY") {
    manifests.set(tabId, { manifest: message.manifest, source: message.source });
    const port = sidebarPorts.get(tabId);
    if (port) {
      port.postMessage({
        type: "MANIFEST_INFO",
        manifest: message.manifest,
        source: message.source,
      });
    }
  }
});

browser.runtime.onConnect.addListener((port) => {
  let boundTabId = null;

  port.onMessage.addListener(async (message) => {
    if (message.type === "SIDEBAR_INIT") {
      boundTabId = message.tabId;
      sidebarPorts.set(boundTabId, port);

      if (manifests.has(boundTabId)) {
        const { manifest, source } = manifests.get(boundTabId);
        port.postMessage({ type: "MANIFEST_INFO", manifest, source });
      } else {
        // Service worker was restarted — re-request from content script
        try {
          const res = await browser.tabs.sendMessage(boundTabId, { type: "GET_MANIFEST" });
          if (res?.manifest) {
            manifests.set(boundTabId, { manifest: res.manifest, source: res.source });
            port.postMessage({
              type: "MANIFEST_INFO",
              manifest: res.manifest,
              source: res.source,
            });
          }
        } catch {}
      }
    }

    if (message.type === "QUERY") {
      await streamQuery(message.tabId, port, message.query);
    }

    if (message.type === "GET_MANIFEST") {
      const entry = manifests.get(message.tabId);
      port.postMessage({
        type: "MANIFEST_INFO",
        manifest: entry?.manifest ?? null,
        source: entry?.source ?? null,
      });
    }

    if (message.type === "HIGHLIGHT_ANCHOR") {
      try {
        await browser.tabs.sendMessage(message.tabId, {
          type: "HIGHLIGHT_ANCHOR",
          anchor: message.anchor,
        });
      } catch {}
    }

    if (message.type === "SAVE_SETTINGS") {
      await browser.storage.sync.set({
        apiKey: message.apiKey,
        provider: message.provider,
      });
      port.postMessage({ type: "SETTINGS_SAVED" });
    }
  });

  port.onDisconnect.addListener(() => {
    if (boundTabId !== null) sidebarPorts.delete(boundTabId);
  });
});

browser.action.onClicked.addListener(() => {
  browser.sidebarAction.toggle();
});
