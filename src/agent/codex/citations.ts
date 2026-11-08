/** Convert Codex's citation syntax at the provider boundary, not its prose. */
export class CodexCitations {
  private readonly urls = new Map<string, string | null>();

  addToolResult(result: unknown, depth = 0): void {
    if (depth > 4) return;
    if (!result || typeof result !== 'object' || !('content' in result)) return;
    const content = result.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (block?.type !== 'text' || typeof block.text !== 'string') continue;
      // Code-mode tool forwarding can wrap a result as JSON inside text.
      const wrapped = readContentEnvelope(block.text);
      if (wrapped) this.addToolResult(wrapped, depth + 1);
      // Source headers bind an opaque reference to a URL; body hyperlinks don't.
      for (const match of block.text.matchAll(/^[^\r\n]* \((https?:\/\/[^\r\n]+)\)\r?\n【([\w-]+)】/gm)) {
        const [, rawUrl, id] = match;
        if (!rawUrl || !id || (this.urls.size >= 4096 && !this.urls.has(id))) continue;
        try {
          const url = new URL(rawUrl);
          if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) continue;
          const safe = url.href.replace(/[()]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
          const previous = this.urls.get(id);
          this.urls.set(id, previous === undefined || previous === safe ? safe : null);
        } catch { /* Invalid source links remain explicitly unavailable. */ }
      }
    }
  }

  render(text: string): string {
    // Preserve literal citation examples inside Markdown code spans/fences.
    return text.replace(/^(?: {4}|\t)[^\n]*(?:\n|$)|(`{3,})[^\n]*\n[\s\S]*?(?:\1|$)|(~{3,})[^\n]*\n[\s\S]*?(?:\2|$)|(`+)[^\n]*?\3|\uE200cite\uE202[^\uE201]*\uE201/gm, token => {
      if (!token.startsWith('\uE200cite\uE202')) return token;
      const ids = token.slice(6, -1).split('\uE202');
      const links = [...new Set(ids.map(id => this.urls.get(id)).filter((url): url is string => Boolean(url)))];
      const rendered = links.map((url, i) => `[来源${links.length > 1 ? i + 1 : ''}](${url})`);
      // shortcut: prior-run/native-search refs without tool result metadata cannot be resolved; hydrate exact-thread sources when available.
      if (ids.some(id => !this.urls.get(id))) rendered.push('（来源链接未提供）');
      return rendered.join(' ');
    });
  }
}

// Code-mode may append opaque, non-JSON provider metadata after valid content.
// Decode only the leading content array; never mine URLs from that metadata.
function readContentEnvelope(text: string): { content: unknown[] } | undefined {
  const prefix = /^\s*\{\s*"content"\s*:\s*\[/.exec(text);
  if (!prefix) return;
  const start = prefix[0].length - 1;
  let depth = 0, quoted = false, escaped = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '[') depth++;
    else if (char === ']' && --depth === 0) {
      try { return { content: JSON.parse(text.slice(start, i + 1)) }; } catch { return; }
    }
  }
}
