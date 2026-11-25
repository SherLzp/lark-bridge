import { describe, expect, it } from 'vitest';
import { buildAgentPrompt } from '../../../src/agent/prompt';
import { projectCodexExchange } from '../../../src/session/im-handoff';

const scope = { chatId: 'c_a', threadId: 'th_a' };
function userMessage(text: string, context: Partial<typeof scope> & { source?: 'im' | 'schedule' } = {}) {
  return { type: 'userMessage', content: [{ type: 'text', text: buildAgentPrompt({
    context: { ...scope, senderId: 'operator', chatType: 'group', source: 'im', ...context },
    userInput: text, instructions: ['SYSTEM SECRET'], attachments: [
      { path: '/private/attachment', kind: 'image' },
    ], quotedMessages: [{ senderId: 'other', messageId: 'x', content: 'QUOTE SECRET', rawContentType: 'text' }],
  }) }] };
}

describe('visible IM handoff', () => {
  it('projects completed user and final text from the exact same group and topic', () => {
    const turn = { status: 'completed', items: [
      userMessage('Remember the decision. access_token=DO_NOT_SEND'),
      { type: 'reasoning', summary: ['PRIVATE THOUGHT'] },
      { type: 'commandExecution', aggregatedOutput: 'TOOL SECRET' },
      { type: 'agentMessage', phase: 'commentary', text: 'PRIVATE PROGRESS' },
      { type: 'agentMessage', phase: 'final_answer', text: 'The launch is on Monday.' },
    ] };
    expect(projectCodexExchange(turn, scope)).toEqual({
      user: 'Remember the decision. access_token=[REDACTED]',
      assistant: 'The launch is on Monday.',
    });
  });

  it('does not export forwards and card payloads that were flattened into legacy user text', () => {
    for (const text of [
      'Look here: <forwarded_messages>another conversation</forwarded_messages>',
      '<interactive_card>{"body":"private card"}</interactive_card>',
    ]) {
      expect(projectCodexExchange({ status: 'completed', items: [
        userMessage(text), { type: 'agentMessage', phase: 'final_answer', text: 'answer derived from the payload' },
      ] }, scope)).toBeUndefined();
    }
  });

  it('rejects failed, unscoped, scheduled or mismatched turns', () => {
    const output = { type: 'agentMessage', text: 'reply' };
    for (const turn of [
      { status: 'failed', items: [userMessage('not done'), output] },
      { status: 'completed', items: [{ type: 'userMessage', content: [{ type: 'text', text: 'terminal' }] }, output] },
      { status: 'completed', items: [userMessage('bad chat', { chatId: 'c_b' }), output] },
      { status: 'completed', items: [userMessage('bad topic', { threadId: 'th_b' }), output] },
      { status: 'completed', items: [userMessage('bad task', { source: 'schedule' }), output] },
      { status: 'completed', items: [userMessage('ok'), userMessage('bad topic', { threadId: 'th_b' }), output] },
    ]) expect(projectCodexExchange(turn, scope)).toBeUndefined();
  });
});
