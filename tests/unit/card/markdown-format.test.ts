import { describe, expect, it } from 'vitest';
import { markdownPost } from '../../../src/card/markdown-post';
import { renderText } from '../../../src/card/text-renderer';
import { renderCard } from '../../../src/card/run-renderer';
import { initialState, type RunState } from '../../../src/card/run-state';

const source = '- **TikTok: **RB_nail 表示已有税理士。\n- ** 小红书： **已查公开评论。';
const expected = '- **TikTok:** RB_nail 表示已有税理士。\n-  **小红书：** 已查公开评论。';
const state = (text: string): RunState => ({ ...initialState, footer: null, terminal: 'done', blocks: [{ kind: 'text', content: text, streaming: false }] });

describe('Lark Markdown delimiter whitespace', () => {
 it('repairs both reported labels in native posts without changing their prose', () => {
  expect(markdownPost(source).zh_cn.content[0]?.[0]?.text).toBe(expected);
 });
 it('uses the same normalization for text/streaming markdown and CardKit', () => {
  expect(renderText(state(source))).toBe(expected);
  expect(JSON.stringify(renderCard(state(source)))).toContain(JSON.stringify(expected).slice(1,-1));
 });
 it.each([
  '**正常加粗** [链接](https://example.org) _斜体_ `code`',
  '`** label: **`',
  '```markdown\n** label: **\n```',
  '~~~markdown\n** label: **\n~~~',
  '```markdown\n** label: **',
  '\\*\\* literal \\*\\*',
  '**   **',
  '`2 ** 3 + 4 ** 5`',
  '    2 ** 3 + 4 ** 5',
  '\t** label: **',
  '> ✅ **Bash** — echo 2 ** 3 + 4 ** 5',
 ])('preserves literal or already valid content: %s', text => {
  expect(markdownPost(text).zh_cn.content[0]?.[0]?.text).toBe(text);
 });
 it('does not repair literal command syntax inside tool summaries', () => {
  const tool = { id: 'math', name: 'Bash', input: { command: 'echo 2 ** 3 + 4 ** 5' }, status: 'done' as const };
  expect(renderText({ ...state(''), blocks: [{ kind: 'tool', tool }] })).toBe('> ✅ **Bash** — echo 2 ** 3 + 4 ** 5');
 });
 it('does not change whitespace inside the bold text or eat following text', () => {
  expect(markdownPost('**  hello   world:  **next').zh_cn.content[0]?.[0]?.text)
   .toBe('  **hello   world:**  next');
 });
});

it('separates a punctuation-ending strong span from adjacent Chinese prose', () => {
  expect(markdownPost('**税额可能增加。**若跨地区，另行处理。').zh_cn.content[0]?.[0]?.text)
    .toBe('**税额可能增加。** 若跨地区，另行处理。');
  expect(markdownPost('**请说明这三点？**就能确定范围。').zh_cn.content[0]?.[0]?.text)
    .toBe('**请说明这三点？** 就能确定范围。');
});
it('separates punctuation-starting emphasis without touching literals or links', () => {
  expect(markdownPost('参见**「说明」**正文').zh_cn.content[0]?.[0]?.text)
    .toBe('参见 **「说明」** 正文');
  expect(markdownPost('`**税额。**若` [来源](https://example.org/a**b)').zh_cn.content[0]?.[0]?.text)
    .toBe('`**税额。**若` [来源](https://example.org/a**b)');
});
it('preserves paired delimiters in link destinations and bare URLs', () => {
  for (const text of ['[来源](/a**b.**c)', 'https://example.org/a**b.**c', '<https://example.org/a**b.**c>']) {
    expect(markdownPost(text).zh_cn.content[0]?.[0]?.text).toBe(text);
  }
});
it('preserves nested relative link destinations containing emphasis-like bytes', () => {
  const text = '[来源](/archive(a(b))/item**v1.**pdf) **说明。**然后继续';
  expect(markdownPost(text).zh_cn.content[0]?.[0]?.text)
    .toBe('[来源](/archive(a(b))/item**v1.**pdf) **说明。** 然后继续');
});
