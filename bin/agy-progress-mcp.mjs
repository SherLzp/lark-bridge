import { createInterface } from 'node:readline';

const definitions = [
  { name: 'report_activity', field: 'title', max: 80,
    detail: { type: 'string', minLength: 1, maxLength: 145,
      description: 'One public sentence with what the evidence showed, what changed, or what you will verify next.' },
    description: 'Send a public progress note to the process panel only, not the chat. '
      + 'During multi-stage work use it at the start, after the first useful finding, and at each meaningful change of evidence or verification stage. '
      + 'Do not leave one broad opening note for the whole run. Use title and detail, skip routine tool counts, and never send private reasoning or raw tool data.' },
  { name: 'report_progress', field: 'message', max: 400,
    description: 'Submit one short user-facing chat update for a material finding, completed milestone, or decision/blocker. '
      + 'Skip routine steps and repeated updates. Never send private reasoning, raw tool data, or the final answer here.' },
];
const tools = definitions.map(({ name, description, field, max, detail }) => ({
  name, description, inputSchema: {
    type: 'object', required: [field], additionalProperties: false,
    properties: { [field]: { type: 'string', minLength: 1, maxLength: max }, ...(detail ? { detail } : {}) },
  },
}));
const validLine = (value, max) => typeof value === 'string' && value.length <= max
  && value.trim() && !/[\u0000-\u001f\u007f-\u009f]/u.test(value.trim());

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
      const args = params?.arguments;
      const accepted = intent && validLine(args?.[intent.field], intent.max)
        && (args?.detail === undefined || (intent.detail && validLine(args.detail, intent.detail.maxLength)));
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
