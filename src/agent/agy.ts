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
import { StdioRpc, StdioRpcError, rpcObject, type RpcObject } from './stdio-rpc';
import { AgyImageError, encodeAgyImages, type AgyImageBlock } from './agy-images';
import { BRIDGE_LARGE_FILE_DELIVERY } from './bridge-system-prompt';
import type { AttachmentPolicyOptions } from '../media/attachment';

const AGY_MODELS = ['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'claude-opus-5-5'];
const BASE_ARGS = ['acp', '--sandbox', '--include-default-customizations=false'];
const IDLE_MINUTES = 30;
const TURN_IDLE_TIMEOUT_MS = IDLE_MINUTES * 60_000;
const MAX_PROGRESS_TOOLS = 128;
// Display and tracking are independent: long runs can pass the card's budget
// without losing liveness for an acknowledged tool or the safe steer fence.
const MAX_TRACKED_TOOLS = 1_024;
const NO_REPLAY = '没有自动重跑，也没有切换模型。';
const PROGRESS_SERVER = 'lark-bridge-progress';
const PROGRESS_TOOL = `mcp_${PROGRESS_SERVER}_report_progress`;
const ACTIVITY_TOOL = `mcp_${PROGRESS_SERVER}_report_activity`;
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

function terminalProviderStatus(answer: string): number | undefined {
  // AGY 1.5 can report a provider failure as an ACP text warning followed by
  // end_turn. Match only the terminal status line, not mentions in the reply.
  const text = answer.trimEnd();
  const line = text.slice(text.lastIndexOf('\n') + 1);
  const code = /^⚠\uFE0F? [A-Z][A-Z0-9_]* \(code ([45][0-9]{2})\): \S[^\r\n]*$/u.exec(line)?.[1];
  return code === undefined ? undefined : Number(code);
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
  if (update.name === PROGRESS_TOOL) return { name: update.name, text: publicLine(rpcObject(update.rawInput).message, 400) };
  if (update.name === ACTIVITY_TOOL) {
    const input = rpcObject(update.rawInput);
    const detail = publicLine(input.detail, 145);
    return { name: update.name, text: input.detail === undefined || detail ? publicLine(input.title, 80) : undefined, detail };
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
    let imageCapable: boolean | undefined;
    let imageLinks = false;
    let prompting = false;
    let stopping = false;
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
    const events = new Readable({ objectMode: true, read() {} });
    const publish = (event: AgentEvent) => events.push(event);
    const tools = new Map<string, { id?: string; finished: boolean; publication?: AgyPublication }>();
    const milestones = new Set<string>();
    const activities = new Set<string>();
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
          if (failed || !text || (update.name !== undefined && update.name !== name)) return;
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
      });

    function clearIdleCheck(): void {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }

    function scheduleIdleCheck(wait: number): void {
      idleTimer = setTimeout(() => {
        idleTimer = undefined;
        if (!prompting || stopping) return;
        const remaining = TURN_IDLE_TIMEOUT_MS - (performance.now() - activityAt);
        if (remaining > 0) {
          scheduleIdleCheck(Math.ceil(remaining));
          return;
        }
        // An acknowledged native operation can legitimately be silent.
        // Its next update re-arms the watchdog.
        if ([...tools.values()].some(tool => !tool.finished && !tool.publication)) return;
        idleTimedOut = true;
        void stop().catch(() => rpc.close());
      }, wait);
      idleTimer.unref();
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

    const waitForExit = (timeoutMs: number) => Promise.race([
      rpc.exited.then(() => true), delay(timeoutMs, false, { ref: false }),
    ]);
    const stop = async () => {
      if (!stopping) {
        stopping = true;
        clearIdleCheck();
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
        let next: typeof followUp;
        let upstreamStatus: number | undefined;
        do {
          if (stopping) throw new Error('AGY cancelled');
          if (next ? !next.allowed() : opts.stillAuthorized && !opts.stillAuthorized()) {
            publish(failure('agy_scope_changed', '当前会话的路由或权限已变化，未发送这条请求。'));
            return;
          }
          stage = next ? '接续补充' : '执行请求';
          answer = '';
          tools.clear();
          unknownToolState = turnObserved = cancelRequested = false;
          prompting = true;
          noteActivity();
          const images = next?.images ?? firstImages;
          const response = await rpc.request('session/prompt', {
            sessionId, prompt: [
              { type: 'text', text: PROGRESS_INSTRUCTION },
              ...(next ? [{ type: 'text', text: CONTINUATION_INSTRUCTION }] : []),
              ...(images.some(block => block.type === 'resource_link') ? [{ type: 'text', text: LINKED_IMAGE_INSTRUCTION }] : []),
              { type: 'text', text: next?.prompt ?? opts.prompt },
              ...images,
            ],
          }, null, next ? () => {
            // Once written, outcome may be ambiguous on transport failure. Do not enqueue it again.
            settleFollowUp(true);
            publish({ type: 'progress', delta: '补充已交给同一个 AGY 会话。' });
          } : undefined);
          prompting = false;
          clearIdleCheck();
          if (stopping) throw new Error('AGY cancelled');
          const ended = response.stopReason === 'end_turn';
          upstreamStatus = ended ? terminalProviderStatus(answer) : undefined;
          // If cancel raced a natural end, do not let that notification hit a new prompt.
          const canContinue = upstreamStatus === undefined && (cancelRequested ? response.stopReason === 'cancelled' : ended);
          next = canContinue && followUp?.allowed() ? followUp : undefined;
          if (upstreamStatus === undefined && !next && (!ended || !answer.trim())) {
            publish(promptFailure(response.stopReason));
            return;
          }
        } while (next);
        accepting = false;
        stage = '保存会话';
        try {
          await rpc.request('session/close', { sessionId }, 5_000);
        } catch (error) {
          // Cleanup must not replace the already observed provider failure.
          if (upstreamStatus === undefined) throw error;
        }
        if (stopping) throw new Error('AGY cancelled');
        if (upstreamStatus !== undefined) {
          publish(failure('agy_upstream_http_error', `AGY 模型服务返回 HTTP ${upstreamStatus}，这轮没有完成。`));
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
        rpc.close();
        events.push(null);
      }
    })();

    return {
      runId: opts.runId, followUpMode: 'continue', steer, stop, waitForExit, events,
    };
  }
}
