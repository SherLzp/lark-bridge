/** The same native post Markdown element used by LarkChannel.send({ markdown }). */
export function markdownPost(markdown: string): {
  zh_cn: { title: string; content: { tag: 'md'; text: string }[][] };
} {
  // Do not strip markers or rewrite the agent's prose. Plain text messages
  // cannot render Markdown; the post renderer must receive the original text.
  return { zh_cn: { title: '', content: [[{ tag: 'md', text: markdown }]] } };
}
