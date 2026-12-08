import { mkdtemp, open, readdir, readFile, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { ProfileConfig } from '../config/profile-schema';
import type { AgentAdapter, AgentEvent, AgentRun, AgentRunOptions } from './types';
import type { AgentModelChoice } from './models';
import { buildLarkChannelEnv, type LarkChannelEnvContext } from './lark-channel-env';
import { StdioRpc, StdioRpcError, rpcObject, type RpcObject } from './stdio-rpc';
import { AgyImageError, encodeAgyImages, type AgyImageBlock } from './agy-images';
import { BRIDGE_LARGE_FILE_DELIVERY } from './bridge-system-prompt';
import type { AttachmentPolicyOptions } from '../media/attachment';

const AGY_MODELS = ['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'claude-opus-5-5'];
const BASE_ARGS = ['acp', '--sandbox', '--include-default-customizations=false'];
const IDLE_MINUTES = 30;
const TURN_IDLE_TIMEOUT_MS = IDLE_MINUTES * 60_000;
const DEFAULT_MODEL_KEY_RECOVERY_DELAYS_MS = [1_000, 3_000] as const;
const MAX_PROGRESS_TOOLS = 128;
// Display and tracking are independent: long runs can pass the card's budget
// without losing liveness for an acknowledged tool or the safe steer fence.
const MAX_TRACKED_TOOLS = 1_024;
const MAX_TRACKED_CONVERSATIONS = 256;
const MAX_TRACKED_TASK_FILES = 256;
const NO_REPLAY = '没有自动重跑，也没有切换模型。';
const PROGRESS_SERVER = 'lark-bridge-progress';
const PROGRESS_TOOL = 'report_progress';
const ACTIVITY_TOOL = 'report_activity';
const MAX_MILESTONES = 3;
const MAX_ACTIVITY_NOTES = 24;
const PROGRESS_INSTRUCTION = '飞书过程面板使用 report_activity，写给用户看。让用户能据此判断方向对不对：title 说当前在核对什么，detail 用一句话说证据、判断变化或下一步要证实的问题。用用户的语言。'
  + '多阶段任务必须随工作推进更新面板：第一批实质工作之前说明要核对的点；拿到第一项有意义的证据后，先报告发现与下一步再继续。'
  + '随后每当新证据改变判断、进入下一项独立验证、核验通过或失败且工作还在继续时，再报一条。不要把这些说明攒到收尾，不要用一条笼统的计划覆盖整轮。'
  + '只说已确认的证据，并区分还要验证的事；不列工具次数、原命令或逐步日志。短问答不必发，重复信息也不发。过程说明只进面板。'
  + '\n需要在任务结束前告诉用户关键进展时，调用 report_progress，用对方的语言写一两句，Bridge 会回复到原会话。'
  + '只在有改变后续方向的发现、完成有意义的阶段、或遇到需要用户知道或决定的阻塞时发。短任务、例行工具动作、重复信息不发。'
  + '发送前按工作区的文案要求复核实际文字。只写适合发回当前会话的内容，不发思考原文、命令参数、工具输出、私密信息或最终答案。'
  + '发完继续做已获授权的工作，最终答案仍用正常回复。'
  + '\n' + BRIDGE_LARGE_FILE_DELIVERY;
const LINKED_IMAGE_INSTRUCTION = '这条请求的图片原件可通过附带的本机引用读取。请用原生视觉查看原图，不能仅凭文件名推断；无法读取时明确说明。不要把本机路径当作发给用户的存储链接。';
const CONTINUATION_INSTRUCTION = '这是同一 AGY 会话的补充指令。接着处理未完成的工作，不要重跑原始请求。'
  + '已完成或结果未确认的外部操作，不要直接重复执行。';
const MODEL_KEY_RECOVERY_INSTRUCTION = '上一轮执行因 AGY 模型映射瞬时刷新异常中断。请在同一会话先核对已保存的工具结果与文件状态，接着完成剩余工作并给出完整最终答复。已执行完成的操作不要重复；结果未确认的外部操作先核实状态再决定下一步。';

function mcpScript(name: string): string {
  const root = import.meta.url.endsWith('/agy.ts') ? '../..' : '..';
  return fileURLToPath(new URL(`${root}/bin/${name}`, import.meta.url));
}

function publicLine(message: unknown, limit: number): string | undefined {
  if (typeof message !== 'string' || message.length > limit) return;
  const text = message.trim();
  if (text && !/[\u0000-\u001f\u007f-\u009f]/u.test(text)) return text;
}

function progressToolName(kind: unknown): string {
  switch (kind) {
    case 'read': return '读取文件';
    case 'edit': return '编辑文件';
    case 'move': return '移动文件';
    case 'delete': return '删除内容';
    case 'execute': return '执行命令';
    case 'search': return '搜索';
    case 'fetch': return '读取外部内容';
    default: return 'Antigravity 工具';
  }
}

type AgyFailure = Extract<AgentEvent, { type: 'error' }>;
function failure(code: string, message: string, terminationReason: AgyFailure['terminationReason'] = 'failed'): AgyFailure {
  return { type: 'error', code, message: message + NO_REPLAY, terminationReason };
}

function promptFailure(reason: unknown): AgyFailure {
  switch (reason) {
    case 'max_turn_requests':
      return failure('agy_max_turn_requests', 'AGY 达到本轮请求次数上限，任务未确认完成。');
    case 'max_tokens':
      return failure('agy_max_tokens', 'AGY 达到本轮输出上限，任务未确认完成。');
    case 'refusal':
      return failure('agy_refusal', 'AGY 返回拒绝，任务未确认完成。');
    case 'cancelled':
      return failure('agy_native_cancelled', 'AGY 原生会话已取消，任务未确认完成。', 'interrupted');
    case 'end_turn':
      return failure('agy_empty_reply', 'AGY 已结束本轮，但没有返回可确认的最终答复。');
    default:
      return failure('agy_no_completion', 'AGY 没有返回有效的结束确认。');
  }
}

type TerminalAgyWarning =
  | { kind: 'http'; status: number }
  | { kind: 'transient_model_key' }
  | { kind: 'executor' };

function terminalAgyWarning(answer: string): TerminalAgyWarning | undefined {
  // AGY 1.5 can report a provider or executor failure as an ACP text warning
  // followed by end_turn. Match only the terminal status line, not mentions in the reply.
  const text = answer.trimEnd();
  const line = text.slice(text.lastIndexOf('\n') + 1);
  const code = /^⚠\uFE0F? [A-Z][A-Z0-9_]* \(code ([45][0-9]{2})\): \S[^\r\n]*$/u.exec(line)?.[1];
  if (code !== undefined) return { kind: 'http', status: Number(code) };
  if (/^⚠\uFE0F? agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M\d+: model not found$/u.test(line)) {
    return { kind: 'transient_model_key' };
  }
  if (/^⚠\uFE0F? agent executor error: \S[^\r\n]*$/u.test(line)) {
    return { kind: 'executor' };
  }
  return undefined;
}

function collectToolTexts(update: RpcObject): string[] {
  const texts: string[] = [];
  const push = (val: unknown) => {
    if (typeof val === 'string' && val.length > 0 && val.length <= 65_536) texts.push(val);
  };
  if (typeof update.rawOutput === 'string') push(update.rawOutput);
  else if (update.rawOutput && typeof update.rawOutput === 'object') {
    try { push(JSON.stringify(update.rawOutput)); } catch { /* ignore */ }
  }
  if (Array.isArray(update.content)) {
    for (const raw of update.content) {
      const item = rpcObject(raw);
      push(item.text);
      push(rpcObject(item.content).text);
    }
  }
  return texts;
}

async function hasLiveNonMcpChildProcess(pid: number | undefined, mcpScripts: ReadonlySet<string>): Promise<boolean> {
  if (!pid || process.platform !== 'linux') return false;
  try {
    const tids = await readdir(`/proc/${pid}/task`);
    const childPids = new Set<number>();
    for (const tid of tids) {
      if (!/^\d+$/.test(tid)) continue;
      const raw = await readFile(`/proc/${pid}/task/${tid}/children`, 'utf8').catch(() => '');
      for (const token of raw.trim().split(/\s+/)) {
        const childPid = Number(token);
        if (Number.isSafeInteger(childPid) && childPid > 0) childPids.add(childPid);
      }
    }
    for (const childPid of childPids) {
      const procStat = await readFile(`/proc/${childPid}/stat`, 'utf8').catch(() => '');
      const stateMatch = /^\d+\s+\([^)]*\)\s+([A-Za-z])/.exec(procStat);
      if (!stateMatch || stateMatch[1] === 'Z') continue;
      const cmdline = await readFile(`/proc/${childPid}/cmdline`, 'utf8').catch(() => '');
      const args = cmdline.split('\0').filter(Boolean);
      if (args.length === 0) continue;
      if (args.some(arg => mcpScripts.has(arg))) continue;
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function requestFailure(error: unknown, stage: string): AgyFailure {
  if (!(error instanceof StdioRpcError)) return failure('agy_run_failed', `AGY 未能${stage}，任务结果未确认。`);
  switch (error.kind) {
    case 'deadline':
      return failure('agy_rpc_timeout', `AGY 在${stage}阶段没有及时回应。`, 'timeout');
    case 'remote':
      return failure('agy_native_rpc_error', `AGY 在${stage}阶段返回原生错误${error.nativeCode === undefined
        ? '' : `（ACP ${error.nativeCode}）`}，任务结果未确认。`);
    case 'protocol':
      return failure('agy_protocol_error', `AGY 在${stage}阶段返回了无法处理的协议消息。`);
    case 'closed':
      return failure('agy_transport_closed', `与 AGY 执行进程的连接在${stage}阶段中断，任务结果未确认。`);
  }
}

type AgyPublication = { name: typeof PROGRESS_TOOL | typeof ACTIVITY_TOOL; text?: string; detail?: string };
function publicTool(update: RpcObject): AgyPublication | undefined {
  let input = rpcObject(update.rawInput);
  let name: unknown;
  // 1.5.26 routes MCP through a shared native tool. Only the bridge's
  // registered server may publish; display titles and tool output are not identities.
  if (update.name === 'call_mcp_tool' && input.ServerName === PROGRESS_SERVER) {
    name = input.ToolName;
    input = rpcObject(input.Arguments);
  } else if (update.name === `mcp_${PROGRESS_SERVER}_${PROGRESS_TOOL}`) {
    name = PROGRESS_TOOL;
  } else if (update.name === `mcp_${PROGRESS_SERVER}_${ACTIVITY_TOOL}`) {
    name = ACTIVITY_TOOL;
  }
  if (name === PROGRESS_TOOL) return { name, text: publicLine(input.message, 400) };
  if (name === ACTIVITY_TOOL) {
    const detail = publicLine(input.detail, 145);
    return { name, text: input.detail === undefined || detail ? publicLine(input.title, 80) : undefined, detail };
  }
}

function confirmsPublicTool(update: RpcObject, expected: AgyPublication['name']): boolean {
  if (update.name !== undefined) return publicTool(update)?.name === expected;
  // A sparse completion can omit the route; the caller already matched the
  // open session and toolCallId. Reject any routing fields that contradict it.
  const { ServerName, ToolName } = rpcObject(update.rawInput);
  return (ServerName === undefined || ServerName === PROGRESS_SERVER)
    && (ToolName === undefined || ToolName === expected);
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
  const capabilities = rpcObject(init.agentCapabilities);
  const prompt = rpcObject(capabilities.promptCapabilities);
  return {
    sessions: rpcObject(capabilities.sessionCapabilities),
    image: prompt.image === true,
    imageLinks: prompt.embeddedContext === true,
  };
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
    const { sessions: capabilities } = await initialize(rpc);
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
    mediaDir?: string;
    mediaPolicy?: () => AttachmentPolicyOptions;
    memory?: () => ProfileConfig['agyMemory'];
    appDataDir?: string;
    recoveryDelaysMs?: readonly number[];
  } = {}) {}

  async isAvailable(): Promise<boolean> {
    return listAgyModels(this.config.binary).then(models => models.length > 0, () => false);
  }

  run(opts: AgentRunOptions): AgentRun {
    if (!opts.cwd || !isAgyModel(opts.model) || opts.sandbox !== 'danger-full-access'
      || opts.threadId || opts.forkSession || opts.modelProvider || opts.serviceTier) {
      throw new Error('AGY requires a verified full-access IM workspace and an eligible native model');
    }
    const { cwd, model } = opts;
    const recoveryDelays = this.config.recoveryDelaysMs ?? DEFAULT_MODEL_KEY_RECOVERY_DELAYS_MS;
    const memory = this.config.memory?.();
    const progressMcpScript = mcpScript('agy-progress-mcp.mjs');
    const obsidianMcpScript = mcpScript('agy-obsidian-mcp.mjs');
    const mcpScriptSet = new Set([progressMcpScript, obsidianMcpScript]);
    const mcpServers = [{
      name: PROGRESS_SERVER, command: process.execPath, env: [],
      args: [progressMcpScript],
    }];
    if (memory?.workspace === cwd) mcpServers.push({
      name: 'repository-memory', command: process.execPath, env: [],
      args: [obsidianMcpScript, cwd, memory.vault],
    });
    let sessionId: string | undefined;
    let accepting = true;
    let imageCapable: boolean | undefined;
    let imageLinks = false;
    let prompting = false;
    let stopping = false;
    let probingIdle = false;
    let turnObserved = false;
    let cancelRequested = false;
    let unknownToolState = false;
    let toolSequence = 0;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let activityAt = 0;
    let idleTimedOut = false;
    let followUp: { prompt: string; images: AgyImageBlock[]; allowed: () => boolean; settle: (sent: boolean) => void } | undefined;
    let answer = '';
    let stage = '启动';
    const stopAbort = new AbortController();
    const events = new Readable({ objectMode: true, read() {} });
    const publish = (event: AgentEvent) => events.push(event);
    const tools = new Map<string, { id?: string; finished: boolean; publication?: AgyPublication }>();
    const milestones = new Set<string>();
    const activities = new Set<string>();
    const defaultAppDataDir = this.config.appDataDir ?? join(process.env.HOME || homedir(), '.gemini', 'antigravity-cli');
    const appDataDirs = new Set<string>([defaultAppDataDir]);
    const trackedConversations = new Set<string>();
    const trackedTaskFiles = new Set<string>();
    const observedStats = new Map<string, { mtimeMs: number; size: number }>();
    let cachedAcpLog: { pid: number; path: string; offset: number } | undefined;

    function recordNativeRefs(update: RpcObject): void {
      const addedConvs: string[] = [];
      const addedFiles: string[] = [];
      for (const text of collectToolTexts(update)) {
        for (const match of text.matchAll(/file:\/\/\/[^\s"'`<>]+/g)) {
          try {
            const fullPath = fileURLToPath(match[0]);
            const brainMatch = /^(.*)\/brain\/([a-zA-Z0-9_.-]{1,160})(?:\/(.*))?$/.exec(fullPath);
            if (!brainMatch) continue;
            const [, rootDir, convId, relPath] = brainMatch;
            if (rootDir && appDataDirs.size < 8) appDataDirs.add(rootDir);
            if (convId && !trackedConversations.has(convId) && trackedConversations.size < MAX_TRACKED_CONVERSATIONS) {
              trackedConversations.add(convId);
              addedConvs.push(convId);
            }
            if (relPath && /\.(?:log|jsonl)$/i.test(relPath) && !trackedTaskFiles.has(fullPath) && trackedTaskFiles.size < MAX_TRACKED_TASK_FILES) {
              trackedTaskFiles.add(fullPath);
              addedFiles.push(fullPath);
            }
          } catch { /* ignore malformed URI */ }
        }
        if (text.includes('Created the following subagent') || text.includes('logAbsoluteUri') || text.includes('workspaceUris')) {
          for (const idMatch of text.matchAll(/"conversationId"\s*:\s*"([a-zA-Z0-9_.-]{1,160})"/g)) {
            const convId = idMatch[1];
            if (convId && !trackedConversations.has(convId) && trackedConversations.size < MAX_TRACKED_CONVERSATIONS) {
              trackedConversations.add(convId);
              addedConvs.push(convId);
            }
          }
        }
      }
      if (addedConvs.length || addedFiles.length) {
        void seedNativeRefs(addedConvs, addedFiles).catch(() => undefined);
      }
    }

    const settleFollowUp = (sent: boolean): void => {
      const request = followUp;
      followUp = undefined;
      request?.settle(sent);
    };
    const spawnedRpcs: StdioRpc[] = [];
    let rpc: StdioRpc;
    const handleNotification = (source: StdioRpc, method: string, params: RpcObject) => {
      if (source !== rpc || !prompting || stopping || method !== 'session/update' || params.sessionId !== sessionId) return;
      const update = rpcObject(params.update);
      if (['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan']
        .some(kind => update.sessionUpdate === kind)) {
        turnObserved = true;
        if (followUp) setImmediate(cancelAtCheckpoint);
      }
      if (update.sessionUpdate === 'agent_thought_chunk' || update.sessionUpdate === 'plan') {
        noteActivity();
      }
      if (update.sessionUpdate === 'agent_message_chunk') {
        const content = rpcObject(update.content);
        if (content.type !== 'text' || typeof content.text !== 'string') return;
        if (answer.length + content.text.length > 256_000) throw new Error('AGY response too large');
        if (content.text.length) noteActivity();
        answer += content.text;
        return;
      }
      if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return;
      recordNativeRefs(update);
      const callId = update.toolCallId;
      const finished = update.status === 'completed' || update.status === 'failed';
      if (typeof callId !== 'string' || !callId || callId.length > 256) {
        if (!finished) unknownToolState = true;
        return;
      }
      if (finished || update.status === 'in_progress' || update.status === 'pending') noteActivity();
      let tool = tools.get(callId);
      if (!tool && update.sessionUpdate === 'tool_call' && tools.size < MAX_TRACKED_TOOLS) {
        const publication = publicTool(update);
        tool = {
          id: !publication && toolSequence < MAX_PROGRESS_TOOLS ? `agy-tool-${++toolSequence}` : undefined,
          finished: false,
          publication,
        };
        tools.set(callId, tool);
        if (tool.id) publish({ type: 'tool_use', id: tool.id, name: progressToolName(update.kind), input: undefined });
      }
      if (!tool) {
        if (!finished) unknownToolState = true;
        return;
      }
      if (tool.finished || !finished) return;
      tool.finished = true;
      const failed = update.status === 'failed';
      if (tool.publication) {
        const { name, text, detail } = tool.publication;
        // Only successfully completed, explicit public-output tools can
        // supply prose. Never convert agent_thought_chunk into panel text.
        if (failed || !text || !confirmsPublicTool(update, name)) return;
        if (name === ACTIVITY_TOOL) {
          const key = JSON.stringify([text.replace(/\s+/gu, ' '), detail?.replace(/\s+/gu, ' ')]);
          if (activities.size < MAX_ACTIVITY_NOTES && !activities.has(key)) {
            activities.add(key);
            publish({ type: 'activity', title: text, source: 'agent', ...(detail ? { detail } : {}) });
          }
        } else {
          const key = text.replace(/\s+/gu, ' ');
          if (milestones.size < MAX_MILESTONES && !milestones.has(key)) {
            milestones.add(key);
            publish({ type: 'text', delta: `${text}\n\n`, progressId: `agy-milestone-${milestones.size}` });
          }
        }
        return;
      }
      if (tool.id) publish({ type: 'tool_result', id: tool.id, isError: failed,
        output: failed ? '工具调用失败' : '工具调用已完成' });
    };
    const createRpc = (): StdioRpc => {
      const instance: StdioRpc = new StdioRpc(
        this.config.binary ?? 'agy',
        [...BASE_ARGS, '--dangerously-skip-permissions'],
        { cwd, env: agyProcessEnv(this.config.lark) },
        (method, params) => handleNotification(instance, method, params),
      );
      spawnedRpcs.push(instance);
      return instance;
    };
    rpc = createRpc();

    async function inspectConversationPaths(
      convIds: readonly string[],
      taskFiles: readonly string[],
      onPath: (targetPath: string) => Promise<{ mtimeMs: number; isDirectory: boolean } | undefined>,
    ): Promise<void> {
      for (const root of appDataDirs) {
        for (const convId of convIds) {
          await onPath(join(root, 'conversations', `${convId}.db`));
          await onPath(join(root, 'conversations', `${convId}.db-wal`));
          const genRoot = join(root, 'brain', convId, '.system_generated');
          await onPath(join(genRoot, 'messages'));
          await onPath(join(genRoot, 'logs', 'transcript.jsonl'));
          const stepsDir = join(genRoot, 'steps');
          const stepsInfo = await onPath(stepsDir);
          if (stepsInfo?.isDirectory) {
            const stepEntries = await readdir(stepsDir).catch(() => []);
            let maxStep = -1;
            for (const entry of stepEntries) {
              if (/^\d+$/.test(entry)) maxStep = Math.max(maxStep, Number(entry));
            }
            if (maxStep >= 0) {
              await onPath(join(stepsDir, String(maxStep)));
              await onPath(join(stepsDir, String(maxStep), 'output.txt'));
            }
          }
          const tasksDir = join(genRoot, 'tasks');
          const tasksInfo = await onPath(tasksDir);
          if (tasksInfo?.isDirectory) {
            const taskEntries = await readdir(tasksDir).catch(() => []);
            for (const entry of taskEntries.slice(0, 64)) {
              await onPath(join(tasksDir, entry));
            }
          }
        }
      }
      for (const taskFile of taskFiles) {
        await onPath(taskFile);
      }
    }

    async function seedNativeRefs(convIds: readonly string[], taskFiles: readonly string[]): Promise<void> {
      await inspectConversationPaths(convIds, taskFiles, async (targetPath) => {
        const st = await stat(targetPath).catch(() => undefined);
        if (!st) return undefined;
        if (!observedStats.has(targetPath)) {
          observedStats.set(targetPath, { mtimeMs: st.mtimeMs, size: st.size });
        }
        return { mtimeMs: st.mtimeMs, isDirectory: st.isDirectory() };
      });
    }

    async function snapshotNativeState(baseline: boolean): Promise<number | undefined> {
      const currentPid = rpc.pid;
      if (!baseline && await hasLiveNonMcpChildProcess(currentPid, mcpScriptSet)) {
        return 0;
      }
      let latestChangedMtimeMs = 0;
      const observePath = async (targetPath: string): Promise<{ mtimeMs: number; isDirectory: boolean } | undefined> => {
        const st = await stat(targetPath).catch(() => undefined);
        if (!st) return undefined;
        const prev = observedStats.get(targetPath);
        observedStats.set(targetPath, { mtimeMs: st.mtimeMs, size: st.size });
        if (!baseline && (!prev || prev.mtimeMs !== st.mtimeMs || prev.size !== st.size)) {
          latestChangedMtimeMs = Math.max(latestChangedMtimeMs, st.mtimeMs);
        }
        return { mtimeMs: st.mtimeMs, isDirectory: st.isDirectory() };
      };

      if (currentPid) {
        if (!cachedAcpLog || cachedAcpLog.pid !== currentPid) {
          cachedAcpLog = undefined;
          const suffix = `-${currentPid}.log`;
          for (const root of appDataDirs) {
            const entries = await readdir(join(root, 'log')).catch(() => []);
            const found = entries.find(name => name.startsWith('acp-server-') && name.endsWith(suffix));
            if (found) {
              cachedAcpLog = { pid: currentPid, path: join(root, 'log', found), offset: 0 };
              break;
            }
          }
        }
        if (cachedAcpLog) {
          const logStat = await stat(cachedAcpLog.path).catch(() => undefined);
          if (logStat) {
            if (baseline) {
              cachedAcpLog.offset = logStat.size;
            } else if (logStat.size > cachedAcpLog.offset) {
              const readFrom = Math.max(cachedAcpLog.offset, logStat.size - 262_144);
              const length = logStat.size - readFrom;
              cachedAcpLog.offset = logStat.size;
              const fh = await open(cachedAcpLog.path, 'r').catch(() => undefined);
              if (fh) {
                try {
                  const buf = Buffer.alloc(length);
                  const { bytesRead } = await fh.read(buf, 0, length, readFrom);
                  const chunk = buf.subarray(0, bytesRead).toString('utf8');
                  if (chunk.includes('v1internal:streamGenerateContent') || chunk.includes('trusted_escape.go')) {
                    latestChangedMtimeMs = Math.max(latestChangedMtimeMs, logStat.mtimeMs);
                  }
                } finally {
                  await fh.close().catch(() => undefined);
                }
              }
            }
          }
        }
      }

      const convIds = sessionId ? [sessionId, ...trackedConversations] : [...trackedConversations];
      await inspectConversationPaths(convIds, [...trackedTaskFiles], observePath);
      if (!baseline && latestChangedMtimeMs > 0) {
        return Math.max(0, Date.now() - latestChangedMtimeMs);
      }
      return undefined;
    }

    function clearIdleCheck(): void {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }

    function scheduleIdleCheck(wait: number): void {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleTimer = undefined;
        void checkIdle();
      }, wait);
      idleTimer.unref();
    }

    async function checkIdle(): Promise<void> {
      if (!prompting || stopping || probingIdle) return;
      const remaining = TURN_IDLE_TIMEOUT_MS - (performance.now() - activityAt);
      if (remaining > 0) {
        scheduleIdleCheck(Math.ceil(remaining));
        return;
      }
      // An acknowledged native operation can legitimately be silent.
      // Its next update re-arms the watchdog.
      if ([...tools.values()].some(tool => !tool.finished && !tool.publication)) return;
      probingIdle = true;
      const nativeElapsedMs = await snapshotNativeState(false).catch(() => undefined);
      probingIdle = false;
      if (!prompting || stopping) return;
      const remainingAfter = TURN_IDLE_TIMEOUT_MS - (performance.now() - activityAt);
      if (remainingAfter > 0) {
        scheduleIdleCheck(Math.ceil(remainingAfter));
        return;
      }
      if ([...tools.values()].some(tool => !tool.finished && !tool.publication)) return;
      if (nativeElapsedMs !== undefined) {
        const effectiveElapsedMs = nativeElapsedMs < TURN_IDLE_TIMEOUT_MS ? nativeElapsedMs : 0;
        activityAt = performance.now() - effectiveElapsedMs;
        scheduleIdleCheck(Math.max(1_000, Math.ceil(TURN_IDLE_TIMEOUT_MS - effectiveElapsedMs)));
        return;
      }
      idleTimedOut = true;
      void stop().catch(() => rpc.close());
    }

    function noteActivity(): void {
      activityAt = performance.now();
      if (!idleTimer) scheduleIdleCheck(TURN_IDLE_TIMEOUT_MS);
    }

    function cancelAtCheckpoint(): void {
      if (!followUp || stopping || !prompting || !sessionId || cancelRequested) return;
      if (!followUp.allowed()) { settleFollowUp(false); return; }
      if (!turnObserved || unknownToolState || [...tools.values()].some(tool => !tool.finished)) return;
      cancelRequested = rpc.notify('session/cancel', { sessionId });
    }

    const prepareImages = (images: readonly string[] = []): Promise<AgyImageBlock[]> => {
      if (images.length && !imageCapable) {
        throw new AgyImageError('agy_image_unsupported', '当前 AGY 接口未声明支持图片，本次未提交文字或图片。');
      }
      return encodeAgyImages(images, { mediaDir: this.config.mediaDir, links: imageLinks, policy: this.config.mediaPolicy?.() });
    };

    const steer = async (prompt: string, images?: readonly string[], stillAuthorized?: () => boolean): Promise<boolean> => {
      const allowed = () => {
        try { return stillAuthorized?.() ?? true; } catch { return false; }
      };
      if (!accepting || stopping || followUp || !prompt.trim() || !allowed() || (images?.length && imageCapable === undefined)) return false;
      // A bad attachment is a permanent rejection, not a reason to replay
      // the supplement after the current work. Verify before cancelling.
      const encoded = images?.length ? await prepareImages(images) : [];
      if (!accepting || stopping || followUp || !allowed()) return false;
      return new Promise(resolve => {
        followUp = { prompt, images: encoded, allowed, settle: resolve };
        publish({ type: 'progress', delta: '收到补充，当前步骤收尾后接续。' });
        setImmediate(cancelAtCheckpoint);
      });
    };

    const allExited = () => Promise.all(spawnedRpcs.map(instance => instance.exited)).then(() => true);
    const waitForExit = (timeoutMs: number) => Promise.race([
      allExited(), delay(timeoutMs, false, { ref: false }),
    ]);
    const stop = async () => {
      if (!stopping) {
        stopping = true;
        stopAbort.abort();
        clearIdleCheck();
        settleFollowUp(false);
        if (prompting && sessionId) {
          if (!cancelRequested) rpc.notify('session/cancel', { sessionId });
          const graceMs = Math.min(opts.stopGraceMs ?? 2_000, 5_000);
          if (graceMs > 0 && await Promise.race([rpc.exited.then(() => true), delay(graceMs, false, { ref: false })])) {
            for (const instance of spawnedRpcs) instance.close();
            await allExited();
            return;
          }
        }
        for (const instance of spawnedRpcs) instance.close();
      }
      await allExited();
    };

    const configureSession = async (targetRpc: StdioRpc, initialState: RpcObject, targetSessionId: string): Promise<boolean> => {
      stage = '设置模型';
      let active = await select(targetRpc, initialState, targetSessionId, 'mode', 'default');
      active = await select(targetRpc, active, targetSessionId, 'model', model);
      if (opts.reasoningEffort) {
        const efforts = values(option(active, 'thought_level'));
        if (!efforts.includes(opts.reasoningEffort)) {
          const requested = /^[a-z0-9-]{1,80}$/.test(opts.reasoningEffort) ? ` \`${opts.reasoningEffort}\`` : '当前档位';
          const available = efforts.length ? `可选档位：${efforts.slice(0, 8).join('、')}。` : '';
          publish({ type: 'error', code: 'agy_effort_unsupported', terminationReason: 'failed',
            message: `\`${model}\` 不支持${requested}。${available}请用 \`/model\` 重新选择。本次未切回 Codex。` });
          return false;
        }
        active = await select(targetRpc, active, targetSessionId, 'thought_level', opts.reasoningEffort);
      }
      if (option(active, 'model').currentValue !== model || option(active, 'mode').currentValue !== 'default'
        || (opts.reasoningEffort && option(active, 'thought_level').currentValue !== opts.reasoningEffort)) {
        throw new Error('ACP selection changed');
      }
      return true;
    };

    void (async () => {
      try {
        const { sessions: capabilities, image, imageLinks: supportsLinks } = await initialize(rpc);
        if (!capabilities.resume || !capabilities.close) throw new Error('ACP resume and close required');
        imageCapable = image;
        imageLinks = supportsLinks;
        if (opts.stillAuthorized && !opts.stillAuthorized()) {
          publish(failure('agy_scope_changed', '当前会话权限已变化，本次未发给 AGY。'));
          return;
        }
        const firstImages = await prepareImages(opts.images);
        if (stopping) throw new Error('AGY cancelled');
        stage = opts.sessionId ? '恢复会话' : '新建会话';
        const state = opts.sessionId
          ? await rpc.request('session/resume', { sessionId: nativeId(opts.sessionId), cwd, mcpServers })
          : await rpc.request('session/new', { cwd, mcpServers });
        sessionId = nativeId(state.sessionId ?? opts.sessionId);
        if (opts.sessionId && sessionId !== opts.sessionId) throw new Error('ACP session substitution');
        trackedConversations.add(sessionId);
        if (!await configureSession(rpc, state, sessionId)) return;
        await snapshotNativeState(true).catch(() => undefined);
        publish({ type: 'progress', delta: 'AGY 会话已就绪，开始处理请求。' });
        let next: typeof followUp;
        let terminalWarning: TerminalAgyWarning | undefined;
        let recoveryAttempt = 0;
        let recoveringModelKey = false;
        do {
          if (stopping) throw new Error('AGY cancelled');
          if (next ? !next.allowed() : opts.stillAuthorized && !opts.stillAuthorized()) {
            publish(failure('agy_scope_changed', '当前会话的路由或权限已变化，未发送这条请求。'));
            return;
          }
          stage = recoveringModelKey ? '恢复执行' : next ? '接续补充' : '执行请求';
          answer = '';
          tools.clear();
          unknownToolState = turnObserved = cancelRequested = false;
          prompting = true;
          noteActivity();
          const images = next ? next.images : recoveringModelKey ? [] : firstImages;
          const promptBlocks = recoveringModelKey
            ? [
              { type: 'text', text: PROGRESS_INSTRUCTION },
              { type: 'text', text: MODEL_KEY_RECOVERY_INSTRUCTION },
              ...(next ? [
                { type: 'text', text: CONTINUATION_INSTRUCTION },
                ...(images.some(block => block.type === 'resource_link') ? [{ type: 'text', text: LINKED_IMAGE_INSTRUCTION }] : []),
                { type: 'text', text: next.prompt },
                ...images,
              ] : []),
            ]
            : [
              { type: 'text', text: PROGRESS_INSTRUCTION },
              ...(next ? [{ type: 'text', text: CONTINUATION_INSTRUCTION }] : []),
              ...(images.some(block => block.type === 'resource_link') ? [{ type: 'text', text: LINKED_IMAGE_INSTRUCTION }] : []),
              { type: 'text', text: next?.prompt ?? opts.prompt },
              ...images,
            ];
          const response = await rpc.request('session/prompt', {
            sessionId, prompt: promptBlocks,
          }, null, next ? () => {
            // Once written, outcome may be ambiguous on transport failure. Do not enqueue it again.
            settleFollowUp(true);
            publish({ type: 'progress', delta: '补充已交给同一个 AGY 会话。' });
          } : undefined);
          prompting = false;
          recoveringModelKey = false;
          clearIdleCheck();
          if (stopping) throw new Error('AGY cancelled');
          const ended = response.stopReason === 'end_turn';
          terminalWarning = ended ? terminalAgyWarning(answer) : undefined;
          if (terminalWarning?.kind === 'transient_model_key' && recoveryAttempt < recoveryDelays.length) {
            const delayMs = recoveryDelays[recoveryAttempt++]!;
            try { await rpc.request('session/close', { sessionId }, 5_000); } catch { /* ignore */ }
            rpc.close();
            await rpc.exited;
            await delay(delayMs, undefined, { ref: false, signal: stopAbort.signal }).catch(() => undefined);
            if (stopping) throw new Error('AGY cancelled');
            if (opts.stillAuthorized && !opts.stillAuthorized()) {
              publish(failure('agy_scope_changed', '当前会话的路由或权限已变化，未恢复这条请求。'));
              return;
            }
            publish({
              type: 'activity',
              title: '恢复中断的 AGY 会话',
              source: 'agent',
              detail: `模型映射瞬时刷新异常，正在原会话恢复执行（${recoveryAttempt}/${recoveryDelays.length}）。`,
            });
            try {
              const freshRpc = createRpc();
              rpc = freshRpc;
              const resumedCaps = await initialize(freshRpc);
              if (!resumedCaps.sessions.resume || !resumedCaps.sessions.close) {
                throw new Error('ACP resume and close required');
              }
              stage = '恢复会话';
              const resumedState = await freshRpc.request('session/resume', { sessionId, cwd, mcpServers });
              if (nativeId(resumedState.sessionId ?? sessionId) !== sessionId) {
                throw new Error('ACP session substitution');
              }
              if (!await configureSession(freshRpc, resumedState, sessionId)) return;
              await snapshotNativeState(true).catch(() => undefined);
            } catch {
              if (stopping) throw new Error('AGY cancelled');
              publish(failure('agy_model_key_error', 'AGY 模型映射瞬时失效且恢复未成功，这轮没有完成。'));
              return;
            }
            recoveringModelKey = true;
            next = followUp?.allowed() ? followUp : undefined;
            continue;
          }
          // If cancel raced a natural end, do not let that notification hit a new prompt.
          const canContinue = terminalWarning === undefined && (cancelRequested ? response.stopReason === 'cancelled' : ended);
          next = canContinue && followUp?.allowed() ? followUp : undefined;
          if (terminalWarning === undefined && !next && (!ended || !answer.trim())) {
            publish(promptFailure(response.stopReason));
            return;
          }
        } while (next || recoveringModelKey);
        accepting = false;
        stage = '保存会话';
        try {
          await rpc.request('session/close', { sessionId }, 5_000);
        } catch (error) {
          // Cleanup must not replace the already observed provider/executor failure.
          if (terminalWarning === undefined) throw error;
        }
        if (stopping) throw new Error('AGY cancelled');
        if (terminalWarning !== undefined) {
          if (terminalWarning.kind === 'http') {
            publish(failure('agy_upstream_http_error', `AGY 模型服务返回 HTTP ${terminalWarning.status}，这轮没有完成。`));
          } else if (terminalWarning.kind === 'transient_model_key') {
            publish(failure('agy_model_key_error', 'AGY 模型映射瞬时失效且恢复未成功，这轮没有完成。'));
          } else {
            publish(failure('agy_executor_error', 'AGY 执行器内部报错，这轮没有完成。'));
          }
          return;
        }
        publish({ type: 'system', sessionId, model });
        publish({ type: 'final_text', content: answer });
        publish({ type: 'done', sessionId, terminationReason: 'normal' });
      } catch (error) {
        if (idleTimedOut) publish(failure('agy_idle_timeout', `AGY 连续 ${IDLE_MINUTES} 分钟没有新的执行信号，任务已停止。`, 'timeout'));
        else if (stopping) publish({ type: 'error', terminationReason: 'interrupted', message: 'AGY 已停止。' });
        else if (error instanceof AgyImageError) publish(failure(error.code, error.message));
        else publish(requestFailure(error, stage));
      } finally {
        accepting = false;
        clearIdleCheck();
        settleFollowUp(false);
        for (const instance of spawnedRpcs) instance.close();
        events.push(null);
      }
    })();

    return {
      runId: opts.runId, followUpMode: 'continue', steer, stop, waitForExit, events,
    };
  }
}
