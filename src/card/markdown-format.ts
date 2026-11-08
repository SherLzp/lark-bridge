/** Lark rejects strong-emphasis delimiters padded on their inner edge. */
export function normalizeLarkMarkdown(text: string): string {
  return text.replace(/^(?: {4}|\t| {0,3}>)[^\n]*(?:\n|$)|(`{3,})[^\n]*\n[\s\S]*?(?:\1|$)|(~{3,})[^\n]*\n[\s\S]*?(?:\2|$)|(`+)[^\n]*?\3|(?<![\\*])\*\*([^*\n]+)\*\*(?!\*)/gm,
    (token: string, _fence, _tilde, _code, inner: string | undefined) => {
      if (!inner || !inner.trim()) return token;
      const leading = inner.match(/^\s*/)?.[0] ?? '';
      const trailing = inner.match(/\s*$/)?.[0] ?? '';
      return `${leading}**${inner.trim()}**${trailing}`;
    });
}
