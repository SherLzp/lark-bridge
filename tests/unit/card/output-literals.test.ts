import { describe, expect, it } from 'vitest';
import { renderText } from '../../../src/card/text-renderer';
import { renderCard } from '../../../src/card/run-renderer';
import { markdownPost } from '../../../src/card/markdown-post';
import { initialState, reduce } from '../../../src/card/run-state';
import type { AgentEvent } from '../../../src/agent/types';

describe('outbound literals', () => {
  const literal = 'a.b+ops@sub.example.org / git@example.org:team/repo / @李明 / @scope/pkg / pkg@1.2.3';
  const state = ([
    { type: 'tool_use', id: 'one', name: 'Read', input: { file_path: 'noreply@example.net' } },
    { type: 'text', delta: literal },
    { type: 'done', terminationReason: 'normal' },
  ] satisfies AgentEvent[]).reduce(reduce, initialState);
  it('keeps email addresses, SSH remotes and handles copyable in text replies', () => {
    expect(renderText(state)).toContain(literal);
    expect(markdownPost(literal).zh_cn.content).toEqual([[{ tag: 'md', text: literal }]]);
  });
  it('keeps card body and tool text intact without synthesizing mentions', () => {
    const payload = JSON.stringify(renderCard(state));
    expect(payload).toContain(literal);
    expect(payload).toContain('noreply@example.net');
    expect(payload).not.toMatch(/"tag":"at"|<at\b/);
  });
});
