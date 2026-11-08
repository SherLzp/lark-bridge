import { normalizeLarkMarkdown } from './markdown-format';

/** The same native post Markdown element used by LarkChannel.send({ markdown }). */
export function markdownPost(markdown: string): {
  zh_cn: { title: string; content: { tag: 'md'; text: string }[][] };
} {
  // Preserve prose and links; repair delimiter whitespace before Lark parses Markdown.
  return { zh_cn: { title: '', content: [[{ tag: 'md', text: normalizeLarkMarkdown(markdown) }]] } };
}
