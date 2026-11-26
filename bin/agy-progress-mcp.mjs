import { createInterface } from 'node:readline';

const definitions = [
  { name: 'report_activity', field: 'title', max: 80,
    description: 'Give the current work phase a concrete short heading in the process panel only. '
      + 'Use it before starting the first substantial stage of multi-stage work and when the work focus changes. '
      + 'No internal reasoning, paths, commands, data, or routine per-tool announcements.' },
  { name: 'report_progress', field: 'message', max: 400,
    description: 'Submit one short user-facing chat update for a material finding, completed milestone, or decision/blocker. '
      + 'Skip routine steps and repeated updates. Never send private reasoning, raw tool data, or the final answer here.' },
];
const tools = definitions.map(({ name, description, field, max }) => ({
  name, description, inputSchema: {
    type: 'object', required: [field], additionalProperties: false,
    properties: { [field]: { type: 'string', minLength: 1, maxLength: max } },
  },
}));

// No Lark client, recipient, or account access. The active ACP adapter turns a
// successful call into a panel heading or a separate milestone reply.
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
    case 'tools/list': reply({ result: { tools } }); break;
    case 'tools/call': {
      const intent = definitions.find(tool => tool.name === params?.name);
      const message = intent && params?.arguments?.[intent.field];
      const accepted = intent && typeof message === 'string' && message.length <= intent.max
        && message.trim() && !/[\u0000-\u001f\u007f-\u009f]/u.test(message.trim());
      reply({ result: { ...(!accepted ? { isError: true } : {}), content: [{
        type: 'text', text: accepted ? 'Progress submitted locally; delivery has not been confirmed.'
          : 'Expected one short single-line title or progress message.',
      }] } });
      break;
    }
    case 'ping': reply({ result: {} }); break;
    default: reply({ error: { code: -32601, message: 'Method not found' } });
  }
}
