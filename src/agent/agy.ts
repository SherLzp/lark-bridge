import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { ProfileConfig } from '../config/profile-schema';
import type { AgentAdapter, AgentEvent, AgentRun, AgentRunOptions } from './types';
import type { AgentModelChoice } from './models';
import { buildLarkChannelEnv, type LarkChannelEnvContext } from './lark-channel-env';
import { StdioRpc, rpcObject, type RpcObject } from './stdio-rpc';

const AGY_MODELS = ['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'claude-opus-5-5'];
const BASE_ARGS = ['acp', '--sandbox', '--include-default-customizations=false'];
const TURN_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_PROGRESS_TOOLS = 128;

function progressToolName(kind: unknown): string {
  switch (kind) {
    case 'read': return '读取文件';
    case 'edit': return '编辑文件';
    case 'execute': return '执行命令';
    case 'search': return '搜索';
    case 'fetch': return '读取外部内容';
    default: return 'Antigravity 工具';
  }
}

export function isAgyModel(model: unknown): model is string {
  return typeof model === 'string' && AGY_MODELS.includes(model);
}

export function allowsAgy(profile: ProfileConfig): boolean {
  return profile.agentKind === 'codex' && profile.permissions.defaultAccess === 'full'
    && profile.permissions.maxAccess === 'full';
}

export function agyProcessEnv(lark?: LarkChannelEnvContext): NodeJS.ProcessEnv {
  // The native CLI owns its login. Do not pass Codex/provider keys or Bridge's account secrets.
  const keys = /^(HOME|USER|LOGNAME|PATH|SHELL|LANG|LANGUAGE|LC_\w+|TERM|TMPDIR|XDG_(CONFIG|DATA|CACHE|STATE|RUNTIME)_(HOME|DIR)|DBUS_SESSION_BUS_ADDRESS|SSL_CERT_(FILE|DIR)|LARK_CHANNEL(?:_(?:HOME|PROFILE|CONFIG))?|LARKSUITE_CLI_CONFIG_DIR)$/;
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => keys.test(key))),
    ...(lark ? buildLarkChannelEnv(lark) : {}) };
}

async function initialize(rpc: StdioRpc) {
  const init = await rpc.request('initialize', {
    protocolVersion: 1,
    clientInfo: { name: 'lark-channel-bridge', version: '1' },
    clientCapabilities: {},
  });
  if (init.protocolVersion !== 1) throw new Error('Unsupported ACP version');
  return rpcObject(rpcObject(init.agentCapabilities).sessionCapabilities);
}

function option(state: RpcObject, id: string): RpcObject {
  if (!Array.isArray(state.configOptions)) return {};
  return state.configOptions.map(rpcObject).find(entry => entry.id === id && entry.type === 'select') ?? {};
}

function values(entry: RpcObject): string[] {
  if (!Array.isArray(entry.options)) return [];
  return entry.options.flatMap(raw => {
    const row = rpcObject(raw);
    return Array.isArray(row.options) ? row.options.map(rpcObject) : [row];
  }).map(row => row.value).filter((value): value is string =>
    typeof value === 'string' && /^[a-z0-9-]{1,80}$/.test(value));
}

function nativeId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(value)) {
    throw new Error('Invalid ACP session id');
  }
  return value;
}

export async function listAgyModels(binary = 'agy'): Promise<AgentModelChoice[]> {
  const cwd = await mkdtemp(join(tmpdir(), 'bridge-acp-catalog-'));
  let rpc: StdioRpc | undefined;
  try {
    rpc = new StdioRpc(binary, BASE_ARGS, { cwd, env: agyProcessEnv() });
    const capabilities = await initialize(rpc);
    if (!capabilities.resume || !capabilities.close) throw new Error('ACP resume and close required');
    let state = await rpc.request('session/new', { cwd, mcpServers: [] });
    const sessionId = nativeId(state.sessionId);
    state = await select(rpc, state, sessionId, 'mode', 'default');
    const supported = values(option(state, 'model'));
    const models: AgentModelChoice[] = [];
    for (const model of AGY_MODELS) {
      if (!supported.includes(model)) continue;
      state = await select(rpc, state, sessionId, 'model', model);
      const thought = option(state, 'thought_level');
      const efforts = values(thought);
      const defaultEffort = thought.currentValue;
      if (typeof defaultEffort === 'string' && efforts.includes(defaultEffort)) {
        models.push({ model, modelProvider: 'agy', efforts, defaultEffort });
      }
    }
    await rpc.request('session/close', { sessionId }, 5_000);
    return models;
  } finally {
    rpc?.close();
    await rpc?.exited;
    await rm(cwd, { recursive: true, force: true });
  }
}

async function select(rpc: StdioRpc, state: RpcObject, sessionId: string, configId: string, value: string) {
  const entry = option(state, configId);
  if (!values(entry).includes(value)) throw new Error('AGY configuration unsupported');
  if (entry.currentValue === value) return state;
  const updated = await rpc.request('session/set_config_option', { sessionId, configId, value });
  if (option(updated, configId).currentValue !== value) throw new Error('AGY rejected configuration');
  return updated;
}

export class AgyAdapter implements AgentAdapter {
  readonly id = 'agy';
  readonly displayName = 'Antigravity';
  constructor(private readonly config: {
    binary?: string;
    lark?: LarkChannelEnvContext;
    memory?: () => ProfileConfig['agyMemory'];
  } = {}) {}

  async isAvailable(): Promise<boolean> {
    return listAgyModels(this.config.binary).then(models => models.length > 0, () => false);
  }

  run(opts: AgentRunOptions): AgentRun {
    if (!opts.cwd || !isAgyModel(opts.model) || opts.sandbox !== 'danger-full-access'
      || opts.threadId || opts.forkSession || opts.images?.length || opts.modelProvider || opts.serviceTier) {
      throw new Error('AGY requires a verified full-access IM workspace and an eligible native model');
    }
    const { cwd, model } = opts;
    const memory = this.config.memory?.();
    const mcpServers = memory?.workspace === cwd ? [{
      name: 'repository-memory', command: process.execPath, env: [],
      args: [fileURLToPath(new URL(`${import.meta.url.endsWith('/agy.ts') ? '../..' : '..'}/bin/agy-obsidian-mcp.mjs`,
        import.meta.url)), cwd, memory.vault],
    }] : [];
    let sessionId: string | undefined;
    let prompting = false;
    let stopping = false;
    let answer = '';
    let stage = '启动';
    let reportedToolResult = false;
    const events = new Readable({ objectMode: true, read() {} });
    const publish = (event: AgentEvent) => events.push(event);
    const tools = new Map<string, { id: string; finished: boolean }>();
    const rpc = new StdioRpc(this.config.binary ?? 'agy', [...BASE_ARGS, '--dangerously-skip-permissions'],
      { cwd, env: agyProcessEnv(this.config.lark) }, (method, params) => {
        if (!prompting || stopping || method !== 'session/update' || params.sessionId !== sessionId) return;
        const update = rpcObject(params.update);
        if (update.sessionUpdate === 'agent_message_chunk') {
          const content = rpcObject(update.content);
          if (content.type !== 'text' || typeof content.text !== 'string') return;
          if (answer.length + content.text.length > 256_000) throw new Error('AGY response too large');
          answer += content.text;
          return;
        }
        if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return;
        const callId = update.toolCallId;
        if (typeof callId !== 'string' || !callId || callId.length > 256) return;
        let tool = tools.get(callId);
        if (!tool && update.sessionUpdate === 'tool_call' && tools.size < MAX_PROGRESS_TOOLS) {
          tool = { id: `agy-tool-${tools.size + 1}`, finished: false };
          tools.set(callId, tool);
          // Only the category and status belong on the shared chat's progress card.
          if (tools.size === 1) publish({ type: 'progress', delta: 'AGY 正在执行任务步骤。' });
          publish({ type: 'tool_use', id: tool.id, name: progressToolName(update.kind), input: undefined });
        }
        if (!tool || tool.finished || (update.status !== 'completed' && update.status !== 'failed')) return;
        tool.finished = true;
        const failed = update.status === 'failed';
        publish({ type: 'tool_result', id: tool.id, isError: failed,
          output: failed ? '工具调用失败' : '工具调用已完成' });
        if (!reportedToolResult) {
          reportedToolResult = true;
          publish({ type: 'progress', delta: '已收到步骤结果，AGY 继续处理。' });
        }
      });

    const waitForExit = (timeoutMs: number) => Promise.race([
      rpc.exited.then(() => true), delay(timeoutMs, false, { ref: false }),
    ]);
    const stop = async () => {
      if (!stopping) {
        stopping = true;
        if (prompting && sessionId) {
          rpc.notify('session/cancel', { sessionId });
          if (await waitForExit(Math.min(opts.stopGraceMs ?? 2_000, 5_000))) return;
        }
        rpc.close();
      }
      await rpc.exited;
    };

    void (async () => {
      try {
        const capabilities = await initialize(rpc);
        if (!capabilities.resume || !capabilities.close) throw new Error('ACP resume and close required');
        stage = opts.sessionId ? '恢复会话' : '新建会话';
        const state = opts.sessionId
          ? await rpc.request('session/resume', { sessionId: nativeId(opts.sessionId), cwd, mcpServers })
          : await rpc.request('session/new', { cwd, mcpServers });
        sessionId = nativeId(state.sessionId ?? opts.sessionId);
        if (opts.sessionId && sessionId !== opts.sessionId) throw new Error('ACP session substitution');
        stage = '设置模型';
        let active = await select(rpc, state, sessionId, 'mode', 'default');
        active = await select(rpc, active, sessionId, 'model', model);
        if (opts.reasoningEffort) {
          const efforts = values(option(active, 'thought_level'));
          if (!efforts.includes(opts.reasoningEffort)) {
            const requested = /^[a-z0-9-]{1,80}$/.test(opts.reasoningEffort) ? ` \`${opts.reasoningEffort}\`` : '当前档位';
            const available = efforts.length ? `可选档位：${efforts.slice(0, 8).join('、')}。` : '';
            publish({ type: 'error', code: 'agy_effort_unsupported', terminationReason: 'failed',
              message: `\`${model}\` 不支持${requested}。${available}请用 \`/model\` 重新选择。本次未切回 Codex。` });
            return;
          }
          active = await select(rpc, active, sessionId, 'thought_level', opts.reasoningEffort);
        }
        if (option(active, 'model').currentValue !== model || option(active, 'mode').currentValue !== 'default'
          || (opts.reasoningEffort && option(active, 'thought_level').currentValue !== opts.reasoningEffort)) {
          throw new Error('ACP selection changed');
        }
        stage = '执行请求';
        if (stopping) throw new Error('AGY cancelled');
        prompting = true;
        publish({ type: 'progress', delta: 'AGY 会话已就绪，开始处理请求。' });
        const response = await rpc.request('session/prompt', {
          sessionId, prompt: [{ type: 'text', text: opts.prompt }],
        }, TURN_TIMEOUT_MS);
        prompting = false;
        if (stopping || response.stopReason === 'cancelled') throw new Error('AGY cancelled');
        if (response.stopReason !== 'end_turn' || !answer.trim()) throw new Error('AGY did not finish');
        stage = '保存会话';
        await rpc.request('session/close', { sessionId }, 5_000);
        publish({ type: 'system', sessionId, model });
        publish({ type: 'final_text', content: answer });
        publish({ type: 'done', sessionId, terminationReason: 'normal' });
      } catch {
        publish({ type: 'error', terminationReason: stopping ? 'interrupted' : 'failed',
          message: stopping ? 'AGY 已停止。' : `AGY 未能${stage}。本次没有自动切回 Codex。` });
      } finally {
        rpc.close();
        events.push(null);
      }
    })();

    return {
      runId: opts.runId, followUpMode: 'queue', stop, waitForExit, events,
    };
  }
}
