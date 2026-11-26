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
const PROGRESS_SERVER = 'lark-bridge-progress';
const PROGRESS_TOOL = `mcp_${PROGRESS_SERVER}_report_progress`;
const ACTIVITY_TOOL = `mcp_${PROGRESS_SERVER}_report_activity`;
const MAX_MILESTONES = 3;
const MAX_ACTIVITY_TITLES = 12;
const MAX_TOOL_TITLES = 8;
const PROGRESS_INSTRUCTION = '飞书过程面板用 report_activity 显示当前在做什么，只发简短的动作标题，例如“对照两份台账”或“核验修复结果”。'
  + '多阶段任务确定第一项实际工作后，在开始第一批工具操作前报首个标题；转入不同阶段时再报，不等最终答案，也不逐工具播报。短任务无需加标题。'
  + '用户补充后，仅在实际工作方向改变时更新标题。标题只进面板，不是群消息；不要用“处理中”代替具体动作。'
  + '\n需要在任务结束前告诉用户关键进展时，调用 report_progress，用对方的语言写一两句，Bridge 会回复到原会话。'
  + '只在有改变后续方向的发现、完成有意义的阶段、或遇到需要用户知道或决定的阻塞时发。短任务、例行工具动作、重复信息不发。'
  + '发送前按工作区的文案要求复核实际文字。只写适合发回当前会话的内容，不发思考原文、命令参数、工具输出、私密信息或最终答案。'
  + '发完继续做已获授权的工作，最终答案仍用正常回复。';
const CONTINUATION_INSTRUCTION = '这是同一 AGY 会话的补充指令。接着处理未完成的工作，不要重跑原始请求。'
  + '已完成或结果未确认的外部操作，不要直接重复执行。';

function mcpScript(name: string): string {
  const root = import.meta.url.endsWith('/agy.ts') ? '../..' : '..';
  return fileURLToPath(new URL(`${root}/bin/${name}`, import.meta.url));
}

function publicLine(message: unknown, limit: number): string | undefined {
  if (typeof message !== 'string' || message.length > limit) return;
  const text = message.trim();
  if (text && !/[\u0000-\u001f\u007f-\u009f]/u.test(text)) return text;
}

function progressToolName(kind: unknown): string | undefined {
  switch (kind) {
    case 'read': return '读取文件';
    case 'edit': return '编辑文件';
    case 'move': return '移动文件';
    case 'delete': return '删除内容';
    case 'execute': return '执行命令';
    case 'search': return '搜索';
    case 'fetch': return '读取外部内容';
  }
}

type AgyPublication = { name: typeof PROGRESS_TOOL | typeof ACTIVITY_TOOL; text?: string };
function publicTool(update: RpcObject): AgyPublication | undefined {
  if (update.name === PROGRESS_TOOL || update.name === ACTIVITY_TOOL) {
    const input = rpcObject(update.rawInput);
    return { name: update.name, text: update.name === ACTIVITY_TOOL
      ? publicLine(input.title, 80) : publicLine(input.message, 400) };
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
    const mcpServers = [{
      name: PROGRESS_SERVER, command: process.execPath, env: [],
      args: [mcpScript('agy-progress-mcp.mjs')],
    }];
    if (memory?.workspace === cwd) mcpServers.push({
      name: 'repository-memory', command: process.execPath, env: [],
      args: [mcpScript('agy-obsidian-mcp.mjs'), cwd, memory.vault],
    });
    let sessionId: string | undefined;
    let accepting = true;
    let prompting = false;
    let stopping = false;
    let turnObserved = false;
    let cancelRequested = false;
    let unknownToolState = false;
    let toolSequence = 0;
    let followUp: { prompt: string; allowed: () => boolean; settle: (sent: boolean) => void } | undefined;
    let answer = '';
    let stage = '启动';
    let authoredActivity = false;
    let lastToolActivity: string | undefined;
    let toolActivityCount = 0;
    const events = new Readable({ objectMode: true, read() {} });
    const publish = (event: AgentEvent) => events.push(event);
    const tools = new Map<string, { id?: string; finished: boolean; publication?: AgyPublication }>();
    const milestones = new Set<string>();
    const activityTitles = new Set<string>();
    const settleFollowUp = (sent: boolean): void => {
      const request = followUp;
      followUp = undefined;
      request?.settle(sent);
    };
    const rpc = new StdioRpc(this.config.binary ?? 'agy', [...BASE_ARGS, '--dangerously-skip-permissions'],
      { cwd, env: agyProcessEnv(this.config.lark) }, (method, params) => {
        if (!prompting || stopping || method !== 'session/update' || params.sessionId !== sessionId) return;
        const update = rpcObject(params.update);
        if (['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan']
          .some(kind => update.sessionUpdate === kind)) {
          turnObserved = true;
          if (followUp) setImmediate(cancelAtCheckpoint);
        }
        if (update.sessionUpdate === 'agent_message_chunk') {
          const content = rpcObject(update.content);
          if (content.type !== 'text' || typeof content.text !== 'string') return;
          if (answer.length + content.text.length > 256_000) throw new Error('AGY response too large');
          answer += content.text;
          return;
        }
        if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return;
        const callId = update.toolCallId;
        const finished = update.status === 'completed' || update.status === 'failed';
        if (typeof callId !== 'string' || !callId || callId.length > 256) {
          if (!finished) unknownToolState = true;
          return;
        }
        let tool = tools.get(callId);
        if (!tool && update.sessionUpdate === 'tool_call' && tools.size < MAX_PROGRESS_TOOLS) {
          const publication = publicTool(update);
          tool = {
            id: !publication && toolSequence < MAX_PROGRESS_TOOLS ? `agy-tool-${++toolSequence}` : undefined,
            finished: false,
            publication,
          };
          tools.set(callId, tool);
          if (tool.id) {
            // Until AGY supplies a heading, show observed changes of tool category,
            // not guessed business progress or native commands, paths and titles.
            const category = progressToolName(update.kind);
            if (!authoredActivity && category && category !== lastToolActivity && toolActivityCount < MAX_TOOL_TITLES) {
              lastToolActivity = category;
              toolActivityCount++;
              publish({ type: 'activity', title: category, source: 'tool' });
            }
            publish({ type: 'tool_use', id: tool.id, name: category ?? 'Antigravity 工具', input: undefined });
          }
        }
        if (!tool) {
          if (!finished) unknownToolState = true;
          return;
        }
        if (tool.finished || !finished) return;
        tool.finished = true;
        const failed = update.status === 'failed';
        if (tool.publication) {
          const { name, text } = tool.publication;
          // Only successfully completed, explicit public-output tools can
          // supply prose. Never convert agent_thought_chunk into panel text.
          if (failed || !text || (update.name !== undefined && update.name !== name)) return;
          const key = text.replace(/\s+/gu, ' ');
          if (name === ACTIVITY_TOOL) {
            authoredActivity = true;
            if (activityTitles.size < MAX_ACTIVITY_TITLES && !activityTitles.has(key)) {
              activityTitles.add(key);
              publish({ type: 'activity', title: text, source: 'agent' });
            }
          } else if (milestones.size < MAX_MILESTONES && !milestones.has(key)) {
            milestones.add(key);
            publish({ type: 'text', delta: `${text}\n\n`, progressId: `agy-milestone-${milestones.size}` });
          }
          return;
        }
        if (tool.id) publish({ type: 'tool_result', id: tool.id, isError: failed,
          output: failed ? '工具调用失败' : '工具调用已完成' });
      });

    function cancelAtCheckpoint(): void {
      if (!followUp || stopping || !prompting || !sessionId || cancelRequested) return;
      if (!followUp.allowed()) { settleFollowUp(false); return; }
      if (!turnObserved || unknownToolState || [...tools.values()].some(tool => !tool.finished)) return;
      cancelRequested = rpc.notify('session/cancel', { sessionId });
    }

    const steer = async (prompt: string, images?: readonly string[], stillAuthorized?: () => boolean): Promise<boolean> => {
      const allowed = () => {
        try { return stillAuthorized?.() ?? true; } catch { return false; }
      };
      if (!accepting || stopping || followUp || images?.length || !prompt.trim() || !allowed()) return false;
      return new Promise(resolve => {
        followUp = { prompt, allowed, settle: resolve };
        publish({ type: 'progress', delta: '收到补充，当前步骤收尾后接续。' });
        setImmediate(cancelAtCheckpoint);
      });
    };

    const waitForExit = (timeoutMs: number) => Promise.race([
      rpc.exited.then(() => true), delay(timeoutMs, false, { ref: false }),
    ]);
    const stop = async () => {
      if (!stopping) {
        stopping = true;
        settleFollowUp(false);
        if (prompting && sessionId) {
          if (!cancelRequested) rpc.notify('session/cancel', { sessionId });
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
        publish({ type: 'progress', delta: 'AGY 会话已就绪，开始处理请求。' });
        const deadline = Date.now() + TURN_TIMEOUT_MS;
        let next: typeof followUp;
        do {
          if (stopping) throw new Error('AGY cancelled');
          stage = next ? '接续补充' : '执行请求';
          answer = '';
          tools.clear();
          authoredActivity = false;
          lastToolActivity = undefined;
          unknownToolState = turnObserved = cancelRequested = false;
          prompting = true;
          const response = await rpc.request('session/prompt', {
            sessionId, prompt: [
              { type: 'text', text: PROGRESS_INSTRUCTION },
              ...(next ? [{ type: 'text', text: CONTINUATION_INSTRUCTION }] : []),
              { type: 'text', text: next?.prompt ?? opts.prompt },
            ],
          }, Math.max(1, deadline - Date.now()), next ? () => {
            // Once written, outcome may be ambiguous on transport failure. Do not enqueue it again.
            settleFollowUp(true);
            publish({ type: 'progress', delta: '补充已交给同一个 AGY 会话。' });
          } : undefined);
          prompting = false;
          if (stopping) throw new Error('AGY cancelled');
          const ended = response.stopReason === 'end_turn';
          // If cancel raced a natural end, do not let that notification hit a new prompt.
          const canContinue = cancelRequested ? response.stopReason === 'cancelled' : ended;
          next = canContinue && followUp?.allowed() && Date.now() < deadline
            ? followUp : undefined;
          if (!next && (!ended || !answer.trim())) throw new Error('AGY did not finish');
        } while (next);
        accepting = false;
        stage = '保存会话';
        await rpc.request('session/close', { sessionId }, 5_000);
        publish({ type: 'system', sessionId, model });
        publish({ type: 'final_text', content: answer });
        publish({ type: 'done', sessionId, terminationReason: 'normal' });
      } catch {
        const message = stopping ? 'AGY 已停止。'
          : stage === '接续补充' ? 'AGY 未确认补充处理完成，本次没有自动重发或切换模型。'
            : `AGY 未能${stage}。本次没有自动切回 Codex。`;
        publish({ type: 'error', terminationReason: stopping ? 'interrupted' : 'failed', message });
      } finally {
        accepting = false;
        settleFollowUp(false);
        rpc.close();
        events.push(null);
      }
    })();

    return {
      runId: opts.runId, followUpMode: 'continue', steer, stop, waitForExit, events,
    };
  }
}
