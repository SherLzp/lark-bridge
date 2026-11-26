import { createInterface } from 'node:readline';

const tool = {
  name: 'report_progress',
  description: 'Submit one short user-facing update for a material finding, completed milestone, or decision/blocker. '
    + 'Skip routine steps and repeated updates. Never send private reasoning, raw tool data, or the final answer here.',
  inputSchema: {
    type: 'object', required: ['message'], additionalProperties: false,
    properties: { message: { type: 'string', minLength: 1, maxLength: 400 } },
  },
};

// No Lark client, recipient, or account access. The active ACP adapter turns a
// successful call into commentary, and the existing Bridge reply path routes it.
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (line.length > 65_536) continue;
  let request;
  try { request = JSON.parse(line); } catch { continue; }
  if (typeof request?.id !== 'number' && typeof request?.id !== 'string') continue;
  const { id, method, params } = request;
  const reply = body => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...body })}\n`);
  switch (method) {
    case 'initialize':
      reply({ result: {
        protocolVersion: ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(params?.protocolVersion)
          ? params.protocolVersion : '2024-11-05',
        capabilities: { tools: {} }, serverInfo: { name: 'lark-bridge-progress', version: '1' },
      } });
      break;
    case 'tools/list': reply({ result: { tools: [tool] } }); break;
    case 'tools/call': {
      const message = params?.arguments?.message;
      const accepted = params?.name === tool.name && typeof message === 'string'
        && message.length <= 400 && message.trim() && !/[\u0000-\u001f\u007f-\u009f]/u.test(message.trim());
      reply({ result: { ...(!accepted ? { isError: true } : {}), content: [{
        type: 'text', text: accepted ? 'Progress submitted locally; delivery has not been confirmed.'
          : 'Expected one short single-line progress message.',
      }] } });
      break;
    }
    case 'ping': reply({ result: {} }); break;
    default: reply({ error: { code: -32601, message: 'Method not found' } });
  }
}
