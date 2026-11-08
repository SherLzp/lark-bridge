import { describe, expect, it } from 'vitest';
import { CodexJsonlTranslator } from '../../../src/agent/codex/jsonl';

const source = 'Reference (https://example.org/docs?q=a(b))\n【turn42view0】 [wordlim: 200] Content type: text/html;';
const citation = '\uE200cite\uE202turn42view0\uE201';
function complete(t: CodexJsonlTranslator, text: string) {
  t.translate({ type: 'item.completed', item: { type: 'agent_message', id: 'answer', text } });
  return t.translate({ type: 'turn.completed' }).find(e => e.type === 'final_text');
}
function tool(t: CodexJsonlTranslator, text: string, type = 'mcpToolCall') {
  return t.translate({ type: 'item.completed', item: { type, id: 'search', result: { content: [{ type: 'text', text }] } } });
}

describe('Codex web citations for Lark', () => {
  it.each(['mcpToolCall', 'mcp_tool_call'])('resolves %s tool references without publishing tool bodies', type => {
    const t = new CodexJsonlTranslator();
    expect(tool(t, source, type)).toEqual([]);
    expect(complete(t, `Supported.${citation}`)).toEqual({ type: 'final_text', content: 'Supported.[来源](https://example.org/docs?q=a%28b%29)' });
  });
  it('unwraps JSON-serialized MCP results from code-mode forwarding', () => {
    const t = new CodexJsonlTranslator();
    tool(t, JSON.stringify({ content: [{ type: 'text', text: source }] }));
    expect(complete(t, citation)).toEqual({ type: 'final_text', content: '[来源](https://example.org/docs?q=a%28b%29)' });
  });
  it('reads intact serialized content even when opaque metadata is malformed', () => {
    const t = new CodexJsonlTranslator();
    tool(t, JSON.stringify({ content: [{ type: 'text', text: source }] }).slice(0, -1) + ',\"_meta\":{broken metadata}');
    expect(complete(t, citation)).toEqual({ type: 'final_text', content: '[来源](https://example.org/docs?q=a%28b%29)' });
  });
  it('preserves all references in a citation and deduplicates repeated URLs', () => {
    const t = new CodexJsonlTranslator();
    tool(t, source + '\nOther (https://example.org/other)\n【turn43search0】 [wordlim: 100]');
    const answer = complete(t, 'Yes.\uE200cite\uE202turn42view0\uE202turn43search0\uE202turn42view0\uE201');
    expect(answer).toEqual({ type: 'final_text', content: 'Yes.[来源1](https://example.org/docs?q=a%28b%29) [来源2](https://example.org/other)' });
  });
  it('keeps an explicit unavailable-source notice rather than inventing a URL or leaking markers', () => {
    const t = new CodexJsonlTranslator();
    expect(complete(t, `Claim.${citation}`)).toEqual({ type: 'final_text', content: 'Claim.（来源链接未提供）' });
  });
  it('does not bind references from user/assistant prose or other tool input', () => {
    const t = new CodexJsonlTranslator();
    t.translate({ type: 'item.started', item: { type: 'mcpToolCall', arguments: source } });
    expect(complete(t, citation)).toEqual({ type: 'final_text', content: '（来源链接未提供）' });
  });
  it('does not resolve unsafe URLs or conflict-ambiguous source IDs', () => {
    const t = new CodexJsonlTranslator();
    tool(t, source);
    tool(t, 'Other (https://different.example/)\n【turn42view0】 [wordlim: 100]');
    expect(complete(t, citation)).toEqual({ type: 'final_text', content: '（来源链接未提供）' });
    const unsafe = new CodexJsonlTranslator();
    tool(unsafe, 'Bad (javascript:alert(1))\n【turn42view0】 [wordlim: 100]');
    expect(complete(unsafe, citation)).toEqual({ type: 'final_text', content: '（来源链接未提供）' });
  });
  it('converts commentary too, preserves normal markdown and literal code examples', () => {
    const t = new CodexJsonlTranslator(); tool(t, source);
    const literal = `\n\n\`\`\`text\n${citation}\n\`\`\`\n\`${citation}\``;
    expect(t.translate({ type: 'item.completed', item: { type: 'agent_message', id: 'progress', phase: 'commentary', text: `**Read** [direct](https://example.net).${citation}${literal}` } })).toEqual([
      { type: 'text', delta: `**Read** [direct](https://example.net).[来源](https://example.org/docs?q=a%28b%29)${literal}\n\n`, progressId: 'progress' },
    ]);
  });
  it('preserves indented literal citation examples', () => {
    const t = new CodexJsonlTranslator(); tool(t, source);
    expect(complete(t, '    ' + citation)).toEqual({ type: 'final_text', content: '    ' + citation });
  });
  it('does not share source lookups across runs', () => {
    const first = new CodexJsonlTranslator(); tool(first, source);
    expect(complete(new CodexJsonlTranslator(), citation)).toEqual({ type: 'final_text', content: '（来源链接未提供）' });
  });
});
