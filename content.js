"use strict";

let manifest = null;
let manifestSource = null;

async function checkNativeManifest() {
  try {
    const url = window.location.origin + "/.well-known/wasp.json";
    const res = await fetch(url, { method: "GET" });
    if (!res.ok) return null;
    const json = await res.json();
    // Must have the wasp protocol field to be considered a valid WASP manifest
    if (json.wasp) return json;
    return null;
  } catch {
    return null;
  }
}

function inferTitle() {
  const og = document.querySelector('meta[property="og:title"]');
  if (og?.content) return og.content;
  const h1 = document.querySelector("h1");
  if (h1?.innerText?.trim()) return h1.innerText.trim() + " — " + location.hostname;
  return document.title || location.hostname;
}

function inferSummary() {
  return document.querySelector('meta[name="description"]')?.content || "";
}

function inferKeywords(headings) {
  const meta = document.querySelector('meta[name="keywords"]')?.content;
  if (meta) return meta.split(",").map((k) => k.trim()).filter(Boolean).slice(0, 10);
  return [...new Set(headings.map((h) => h.innerText.trim()).filter(Boolean))].slice(0, 10);
}

function approximateTokens(text) {
  return Math.ceil((text || "").length / 4);
}

function generateManifest() {
  const headings = [...document.querySelectorAll("h1, h2, h3, h4")];

  const chunks = headings.map((el, i) => ({
    id: "chunk_" + String(i + 1).padStart(3, "0"),
    heading: el.innerText.trim(),
    anchor: el.id ? "#" + el.id : null,
    type: el.closest("nav") ? "nav" : "heading",
    depth: parseInt(el.tagName[1], 10),
    tokens: approximateTokens(el.innerText),
    order: i + 1,
  }));

  const interactiveEls = [
    ...document.querySelectorAll('input[type="search"], input[type="text"]'),
    ...document.querySelectorAll("form"),
    ...document.querySelectorAll("button"),
    ...document.querySelectorAll("a[href]"),
  ].slice(0, 10);

  const actions = interactiveEls.map((el, i) => {
    let type = "navigate";
    if (el.tagName === "INPUT") type = "fill";
    else if (el.tagName === "BUTTON") type = "click";
    else if (el.tagName === "FORM") type = "fill";

    const label = (
      el.getAttribute("aria-label") ||
      el.placeholder ||
      el.innerText?.trim() ||
      el.name ||
      el.id ||
      el.tagName.toLowerCase()
    ).slice(0, 80);

    const selector = el.id
      ? "#" + el.id
      : el.name
      ? `${el.tagName.toLowerCase()}[name="${el.name}"]`
      : el.tagName.toLowerCase();

    return {
      id: "action_" + String(i + 1).padStart(3, "0"),
      type,
      label,
      selector,
      description: "",
    };
  });

  return {
    wasp: "1.0",
    url: location.href,
    title: inferTitle(),
    summary: inferSummary(),
    keywords: inferKeywords(headings),
    language: document.documentElement.lang || "en",
    generatedAt: new Date().toISOString(),
    generated: "client",
    chunks,
    actions,
  };
}

function getChunkContent(anchor) {
  if (!anchor) return "";
  const el = document.querySelector(anchor);
  if (!el) return "";

  const headingTags = new Set(["H1", "H2", "H3", "H4", "H5", "H6"]);
  const parts = [];
  let sibling = el.nextElementSibling;
  while (sibling && !headingTags.has(sibling.tagName)) {
    const text = sibling.innerText?.trim();
    if (text) parts.push(text);
    sibling = sibling.nextElementSibling;
  }
  return parts.join("\n").trim();
}

function highlightAnchor(anchor) {
  if (!anchor) return;
  const el = document.querySelector(anchor);
  if (!el) return;

  document
    .querySelectorAll(".agent-manifest-highlight")
    .forEach((e) => e.classList.remove("agent-manifest-highlight"));

  el.classList.add("agent-manifest-highlight");
  el.scrollIntoView({ behavior: "smooth", block: "start" });
  setTimeout(() => el.classList.remove("agent-manifest-highlight"), 3000);
}

browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "FETCH_CHUNK") {
    sendResponse({ content: getChunkContent(message.anchor) });
    return true;
  }
  if (message.type === "HIGHLIGHT_ANCHOR") {
    highlightAnchor(message.anchor);
    sendResponse({ ok: true });
    return true;
  }
  if (message.type === "GET_MANIFEST") {
    sendResponse({ manifest, source: manifestSource });
    return true;
  }
});

async function init() {
  const native = await checkNativeManifest();
  if (native) {
    manifest = native;
    manifestSource = "native";
  } else {
    manifest = generateManifest();
    manifestSource = "client";
  }
  browser.runtime.sendMessage({
    type: "MANIFEST_READY",
    manifest,
    source: manifestSource,
  });
}

init();
