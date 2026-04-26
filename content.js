(function () {
  "use strict";

  // Guard: if background.js re-injects this script into an already-open tab,
  // skip re-initialization entirely (listeners from the first run are still active).
  if (globalThis.__waspLoaded) {
    console.log("[WASP] content script already loaded, skipping re-init");
    return;
  }
  globalThis.__waspLoaded = true;

  console.log("[WASP] content script loaded on:", location.href);

  let manifest = null;
  let manifestSource = null;

  async function checkNativeManifest() {
    try {
      const url = window.location.origin + "/.well-known/wasp.json";
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      const res = await fetch(url, { method: "GET", signal: controller.signal });
      clearTimeout(timeout);
      if (!res.ok) return null;
      const json = await res.json();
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

    const chunks = headings.map((el, i) => {
      // Stamp a synthetic id on headings that have none so every chunk gets
      // a valid anchor and getChunkContent can always resolve the element.
      if (!el.id) el.id = "wasp-" + String(i + 1).padStart(3, "0");
      return {
        id: "chunk_" + String(i + 1).padStart(3, "0"),
        heading: el.innerText.trim(),
        anchor: "#" + el.id,
        type: el.closest("nav") ? "nav" : "heading",
        depth: parseInt(el.tagName[1], 10),
        tokens: approximateTokens(el.innerText),
        order: i + 1,
      };
    });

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

  function slugify(text) {
    return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  }

  function fuzzyFindHeading(anchor) {
    const slug = anchor.replace(/^#/, "").toLowerCase();
    for (const h of document.querySelectorAll("h1,h2,h3,h4,h5,h6")) {
      if (slugify(h.innerText) === slug) return h;
    }
    return null;
  }

  // Collect all text that belongs to the section introduced by headingEl,
  // stopping at the next heading of equal or higher level. Uses the Range API
  // so it works regardless of how deeply the content is nested in the DOM.
  function collectSectionText(headingEl) {
    const depth = parseInt(headingEl.tagName[1], 10);
    const allHeadings = [...document.querySelectorAll("h1,h2,h3,h4,h5,h6")];
    const myIdx = allHeadings.indexOf(headingEl);

    let nextStop = null;
    for (let i = myIdx + 1; i < allHeadings.length; i++) {
      if (parseInt(allHeadings[i].tagName[1], 10) <= depth) {
        nextStop = allHeadings[i];
        break;
      }
    }

    try {
      const range = document.createRange();
      range.setStartAfter(headingEl);
      if (nextStop) {
        range.setEndBefore(nextStop);
      } else {
        const last = document.body.lastChild;
        if (last) range.setEndAfter(last);
        else range.setEnd(document.body, 0);
      }
      return range.toString().trim().replace(/\n{3,}/g, "\n\n");
    } catch (e) {
      console.warn("[WASP] range collection failed:", e.message);
      return "";
    }
  }

  function getChunkContent(anchor) {
    if (!anchor) return "";

    const id = anchor.startsWith("#") ? anchor.slice(1) : anchor;

    // getElementById works even when the id contains characters that break CSS selectors
    // (colons, dots, leading digits, brackets, etc.)
    let el = document.getElementById(id);

    // CSS querySelector as secondary — handles non-id selectors
    if (!el) {
      try { el = document.querySelector(anchor); } catch {}
    }

    // Fuzzy fallback: slugify all heading texts and match against the anchor
    if (!el) {
      el = fuzzyFindHeading(anchor);
      if (el) console.log("[WASP] fetchChunk: fuzzy matched", anchor, "→", el.innerText.trim().slice(0, 60));
    }

    if (!el) {
      console.log("[WASP] fetchChunk: no element found for anchor", anchor);
      return "";
    }

    const content = collectSectionText(el);
    console.log("[WASP] fetchChunk:", anchor, "→", content.length, "chars |", content.slice(0, 120).replace(/\n/g, " "));
    return content;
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
    try {
      const native = await checkNativeManifest();
      if (native) {
        manifest = native;
        manifestSource = "native";
      } else {
        manifest = generateManifest();
        manifestSource = "client";
      }
      console.log("[WASP] manifest ready:", manifestSource, manifest.chunks?.length ?? 0, "chunks");
      try {
        await browser.runtime.sendMessage({
          type: "MANIFEST_READY",
          manifest,
          source: manifestSource,
        });
      } catch (e) {
        // Background may not be ready yet (e.g. extension just loaded).
        // The SIDEBAR_INIT recovery path will pull the manifest via GET_MANIFEST instead.
        console.warn("[WASP] sendMessage(MANIFEST_READY) failed:", e.message);
      }
    } catch (e) {
      console.error("[WASP] init() failed:", e);
    }
  }

  init();
})();
