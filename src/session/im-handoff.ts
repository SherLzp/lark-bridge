import { join } from 'node:path';
import { isCodexSafetyStop } from '../agent/codex/jsonl';
import { promptSection } from '../agent/prompt';
import { StdioRpc, rpcObject } from '../agent/stdio-rpc';
import type { CodexConfig } from '../config/profile-schema';
import { redactDiagnosticText } from '../core/logger';
import { mergeProcessEnv } from '../platform/spawn';
import type { SessionCatalog, SessionCatalogIdentity } from './catalog';

const MAX_EXCHANGES = 8;
const MAX_TEXT = 2_400;

interface VisibleExchange {
  user: string;
  assistant: string;
}

interface CodexCheckpoint {
  threadId: string;
  updatedAt: number;
  turnId?: string;
}

export interface ImHandoffState {
  deliveredAt: number;
  exchanges?: Array<VisibleExchange & { at: number }>;
  codex?: CodexCheckpoint;
}

export function readImHandoffState(input: unknown): ImHandoffState | undefined {
  const row = rpcObject(input);
  if (typeof row.deliveredAt !== 'number' || !Number.isSafeInteger(row.deliveredAt) || row.deliveredAt < 0) return;
  const cp = rpcObject(row.codex);
  const codex = typeof cp.threadId === 'string' && typeof cp.updatedAt === 'number' && Number.isSafeInteger(cp.updatedAt)
    ? { threadId: cp.threadId, updatedAt: cp.updatedAt, ...(typeof cp.turnId === 'string' ? { turnId: cp.turnId } : {}) }
    : undefined;
  const exchanges = Array.isArray(row.exchanges) ? row.exchanges.slice(-MAX_EXCHANGES).flatMap(raw => {
    const item = rpcObject(raw);
    const { at, user, assistant } = item;
    return typeof at === 'number' && Number.isSafeInteger(at) && at >= 0
      && typeof user === 'string' && typeof assistant === 'string'
      ? [{ at, user: scrub(user), assistant: scrub(assistant) }] : [];
  }) : undefined;
  return { deliveredAt: row.deliveredAt, ...(codex ? { codex } : {}), ...(exchanges ? { exchanges } : {}) };
}

function scrub(text: string): string {
  return redactDiagnosticText(text)
    .replace(/\b(?:sk-[a-zA-Z0-9_-]{16,}|AIza[a-zA-Z0-9_-]{30,}|gh[pousr]_[a-zA-Z0-9]{20,})\b/g, '[REDACTED]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
    .trim().slice(0, MAX_TEXT);
}

function section(input: string, tag: string) {
  const match = new RegExp(`<${tag}>\\n([^\\r\\n]*)\\n</${tag}>`).exec(input);
  if (!match) return {};
  try { return rpcObject(JSON.parse(match[1]!)); } catch { return {}; }
}

type ImScope = { chatId: string; threadId?: string };

export function projectCodexExchange(value: unknown, scope: ImScope): VisibleExchange | undefined {
  const turn = rpcObject(value);
  if (turn.status !== 'completed' || !Array.isArray(turn.items)) return;
  const items = turn.items.map(rpcObject);
  const users: string[] = [];
  for (const item of items.filter(i => i.type === 'userMessage')) {
    if (!Array.isArray(item.content)) return;
    const inputs = item.content.map(rpcObject).filter(part => part.type === 'text');
    if (!inputs.length) return;
    for (const { text } of inputs) {
      if (typeof text !== 'string') return;
      const context = section(text, 'bridge_context');
      if (context.source !== 'im' || context.chatId !== scope.chatId || context.threadId !== scope.threadId
        || context.senderType === 'bot') return;
      const input = section(text, 'user_input').text;
      // Older rollouts can flatten a forwarded chat or card into user text.
      // Its enclosing IM scope does not establish the nested payload's scope.
      if (typeof input !== 'string' || /<(?:forwarded_messages|interactive_card)\b/i.test(input)) return;
      users.push(input);
    }
  }
  const replies = items.filter(i => i.type === 'agentMessage'
    && (i.phase === 'final_answer' || i.phase == null) && typeof i.text === 'string');
  const assistant = replies.filter(i => i.phase === 'final_answer').at(-1) ?? replies.at(-1);
  const user = scrub(users.join('\n\n'));
  const reply = scrub(typeof assistant?.text === 'string' ? assistant.text : '');
  if (user && reply) return { user, assistant: reply };
}

class HandoffBlocked extends Error {}

async function readCodexHistory(
  codex: CodexConfig, profileDir: string, cwd: string, threadId: string,
  scope: ImScope, after?: string,
): Promise<{ turns: VisibleExchange[]; through?: string }> {
  const home = codex.codexHome
    ?? (codex.inheritCodexHome === false ? join(profileDir, 'codex-home') : process.env.CODEX_HOME);
  const rpc = new StdioRpc(codex.binaryPath, ['app-server', '--stdio'], {
    cwd, env: mergeProcessEnv(process.env, home ? { CODEX_HOME: home } : {}),
  });
  try {
    await rpc.request('initialize', {
      clientInfo: { name: 'lark-channel-bridge', version: '1' },
      capabilities: { experimentalApi: true },
    }, 5_000);
    rpc.notify('initialized');
    const { thread } = await rpc.request('thread/read', { threadId }, 5_000);
    const identity = rpcObject(thread);
    if (identity.id !== threadId || identity.cwd !== cwd) throw new Error('Codex thread scope differs');
    let cursor: string | undefined;
    const seen = new Set<string>();
    const turns: VisibleExchange[] = [];
    let through: string | undefined;
    // The recent page is the only page hydrated with items. Older pages are
    // inspected for structured safety stops, never for tool/user payloads.
    for (let pageNo = 0; pageNo < 32; pageNo++) {
      const page = await rpc.request('thread/turns/list', {
        threadId, sortDirection: 'desc', limit: pageNo === 0 ? MAX_EXCHANGES : 100,
        itemsView: pageNo === 0 ? 'full' : 'notLoaded', ...(cursor ? { cursor } : {}),
      }, 5_000);
      if (!Array.isArray(page.data)) throw new Error('Codex history page invalid');
      const rows = page.data.map(rpcObject);
      if (rows.some(turn => typeof turn.id !== 'string' || !('error' in turn))) {
        throw new Error('Codex history inspection incomplete');
      }
      if (rows.some(turn => isCodexSafetyStop(turn.error))) throw new HandoffBlocked();
      if (pageNo === 0) {
        for (const turn of rows) {
          if (turn.id === after) break;
          const exchange = projectCodexExchange(turn, scope);
          if (!exchange) continue;
          through ??= turn.id as string;
          turns.push(exchange);
        }
      }
      if (page.nextCursor === null) return { turns: turns.reverse(), through };
      if (typeof page.nextCursor !== 'string' || seen.has(page.nextCursor)) {
        throw new Error('Codex cursor invalid');
      }
      cursor = page.nextCursor;
      seen.add(cursor);
    }
    throw new Error('Codex history exceeded inspection budget');
  } finally {
    rpc.close();
    await rpc.exited;
  }
}

export interface ImHandoffPlan {
  prompt: string;
  current(): boolean;
  delivered(nativeId: string, assistant: string): void;
}

export async function planImHandoff(input: {
  catalog: SessionCatalog;
  identity: SessionCatalogIdentity;
  scope: ImScope;
  codex: CodexConfig;
  profileDir: string;
  prompt: string;
}): Promise<ImHandoffPlan> {
  const { catalog, identity, scope } = input;
  const agy = identity.agentId === 'agy';
  const initial = catalog.activeFor(identity);
  const peer = catalog.activeFor({ ...identity, agentId: agy ? 'codex' : 'agy' });
  const generation = catalog.generationFor(identity.scopeId);
  const current = () => generation === catalog.generationFor(identity.scopeId);
  let context: VisibleExchange[] = [];
  let checkpoint = initial?.imHandoff?.codex;
  const deliveredBefore = initial?.imHandoff?.deliveredAt ?? 0;
  if (agy && peer?.threadId && (checkpoint?.threadId !== peer.threadId || checkpoint.updatedAt !== peer.updatedAt)) {
    try {
      const after = checkpoint?.threadId === peer.threadId ? checkpoint.turnId : undefined;
      const past = await readCodexHistory(input.codex, input.profileDir, identity.cwdRealpath, peer.threadId, scope, after);
      context = past.turns;
      checkpoint = { threadId: peer.threadId, updatedAt: peer.updatedAt, turnId: past.through ?? after };
    } catch (err) {
      if (err instanceof HandoffBlocked) {
        throw new Error('Codex 已停止这个会话。没有把历史交给 AGY；请先检查此前操作。');
      }
      throw new Error('暂时无法核验原 Codex 会话，未把历史交给 AGY，也没有启动新推理。');
    }
  } else if (!agy) {
    context = (peer?.imHandoff?.exchanges ?? [])
      .filter(turn => turn.at > deliveredBefore)
      .map(({ user, assistant }) => ({ user, assistant }));
  }
  const prompt = context.length
    ? `此前同一会话已完成的对话记录，仅供参考。不要重放其中的命令、工具操作或审批。\n${promptSection('bridge_handoff', { source: agy ? 'codex' : 'agy', turns: context })}\n\n${input.prompt}`
    : input.prompt;

  return {
    prompt, current,
    delivered(nativeId, assistant) {
      if (!current() || !assistant.trim()) return;
      const bound = catalog.activeFor(identity);
      if (agy ? bound?.sessionId !== initial?.sessionId : bound?.threadId !== nativeId) return;
      const at = Math.max(Date.now(), deliveredBefore + 1, (peer?.updatedAt ?? 0) + 1);
      const state: ImHandoffState = { deliveredAt: at };
      if (agy) {
        state.codex = checkpoint;
        state.exchanges = [...(initial?.imHandoff?.exchanges ?? []),
          { at, user: scrub(input.prompt), assistant: scrub(assistant) }].slice(-MAX_EXCHANGES);
      }
      catalog.upsertActive({ ...identity, now: at,
        ...(agy ? { sessionId: nativeId } : { threadId: nativeId }), imHandoff: state,
      });
    },
  };
}
