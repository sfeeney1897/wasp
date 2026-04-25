function buildContext(chunks, manifest) {
  const sections = chunks
    .map(
      (c) =>
        `[${c.heading}]${c.anchor ? ` (anchor: ${c.anchor})` : ""}\n${
          c.content || "(content not available)"
        }`
    )
    .join("\n---\n");

  return `You are an AI assistant answering questions about a webpage using the WASP (Web Agent Semantic Protocol).

Page: ${manifest.title}
URL: ${manifest.url}
Summary: ${manifest.summary || "No summary available."}

Relevant sections:
---
${sections}
---

Answer using only the provided sections. When referencing a specific section, note its anchor ID.`;
}

export const providers = {
  claude: {
    endpoint: "https://api.anthropic.com/v1/messages",
    model: "claude-sonnet-4-20250514",
    headers(apiKey) {
      return {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      };
    },
    format(query, chunks, manifest) {
      return {
        model: this.model,
        max_tokens: 1024,
        stream: true,
        system: buildContext(chunks, manifest),
        messages: [{ role: "user", content: query }],
      };
    },
    parseStreamChunk(line) {
      if (!line.startsWith("data: ")) return null;
      const data = line.slice(6).trim();
      if (data === "[DONE]") return null;
      try {
        const json = JSON.parse(data);
        if (
          json.type === "content_block_delta" &&
          json.delta?.type === "text_delta"
        ) {
          return json.delta.text;
        }
      } catch {}
      return null;
    },
  },

  openai: {
    endpoint: "https://api.openai.com/v1/chat/completions",
    model: "gpt-4o",
    headers(apiKey) {
      return {
        Authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      };
    },
    format(query, chunks, manifest) {
      return {
        model: this.model,
        stream: true,
        messages: [
          { role: "system", content: buildContext(chunks, manifest) },
          { role: "user", content: query },
        ],
      };
    },
    parseStreamChunk(line) {
      if (!line.startsWith("data: ")) return null;
      const data = line.slice(6).trim();
      if (data === "[DONE]") return null;
      try {
        const json = JSON.parse(data);
        return json.choices?.[0]?.delta?.content ?? null;
      } catch {}
      return null;
    },
  },

  ollama: {
    endpoint: "http://localhost:11434/api/chat",
    model: "llama3",
    headers() {
      return { "content-type": "application/json" };
    },
    format(query, chunks, manifest) {
      return {
        model: this.model,
        stream: true,
        messages: [
          { role: "system", content: buildContext(chunks, manifest) },
          { role: "user", content: query },
        ],
      };
    },
    parseStreamChunk(line) {
      if (!line.trim()) return null;
      try {
        const json = JSON.parse(line);
        if (json.done) return null;
        return json.message?.content ?? null;
      } catch {}
      return null;
    },
  },

  // Cognition Devin — polling-based, not SSE.
  // background.js handles the poll loop; parseStreamChunk is unused for this provider.
  devin: {
    endpoint: "https://api.cognition.ai/v1/sessions",
    model: "devin",
    headers(apiKey) {
      return {
        Authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      };
    },
    format(query, chunks, manifest) {
      const context = buildContext(chunks, manifest);
      return {
        prompt: `${context}\n\nQuestion: ${query}\n\nPlease answer the question using only the provided WASP page context above.`,
        snapshot_id: null,
      };
    },
    parseStreamChunk() {
      return null;
    },
  },
};
