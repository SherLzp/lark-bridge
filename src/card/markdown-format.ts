/** Preserve literals while making strong-emphasis boundaries valid for Lark. */
export function normalizeLarkMarkdown(text: string): string {
  return text.replace(/^(?: {4}|\t| {0,3}>)[^\n]*(?:\n|$)|(`{3,})[^\n]*\n[\s\S]*?(?:\1|$)|(~{3,})[^\n]*\n[\s\S]*?(?:\2|$)|(`+)[^\n]*?\3|\]\([^\n]*?\)|(?:https?:\/\/|mailto:)[^\s<>]+|(?<![\\*])\*\*([^*\n]+)\*\*(?!\*)/gm,
    (token: string, _fence, _tilde, _code, inner: string | undefined, offset: number, source: string) => {
      if (!inner || !inner.trim()) return token;
      // shortcut: Keep unbroken URL tails literal; a full parser is needed to normalize ambiguous adjoining prose.
      const prefix = source.slice(source.lastIndexOf('\n', offset - 1) + 1, offset);
      if (/(?:https?:\/\/|mailto:|\]\()[^\s]*$/.test(prefix)) return token;
      let leading = inner.match(/^\s*/)?.[0] ?? '';
      let trailing = inner.match(/\s*$/)?.[0] ?? '';
      const content = inner.trim();
      // CommonMark needs a boundary when emphasis starts/ends with punctuation beside text.
      const before = source.slice(Math.max(0, offset - 2), offset);
      const after = source.slice(offset + token.length, offset + token.length + 2);
      if (!leading && /^[\p{P}\p{S}]/u.test(content) && /[^\s\p{P}\p{S}]$/u.test(before)) leading = ' ';
      if (!trailing && /[\p{P}\p{S}]$/u.test(content) && /^[^\s\p{P}\p{S}]/u.test(after)) trailing = ' ';
      return `${leading}**${inner.trim()}**${trailing}`;
    });
}
