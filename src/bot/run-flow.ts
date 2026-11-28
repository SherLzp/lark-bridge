import type { AgentCapability } from '../agent/capability';
import { chatServiceTier, resolveRunModel } from '../agent/models';
import { allowsAgy, isAgyModel } from '../agent/agy';
import type { AgentAdapter, AgentEvent } from '../agent/types';
import type { AgyModelSelection } from '../config/schema';
import type { ProfileConfig } from '../config/profile-schema';
import type { AccessDecision } from '../policy/access';
import {
  evaluateRunPolicy,
  type AgentAttachment,
  type RunPolicyAllow,
  type RunPolicyReject,
  type ScopeContext,
} from '../policy/run-policy';
import {
  resolveWorkingDirectory,
  type WorkingDirectoryRejectReason,
  type WorkingDirectoryResolveResult,
} from '../policy/workspace';
import type { RunExecution, RunExecutor } from '../runtime/run-executor';
import { RunRejected, type RunRejectedCode } from '../runtime/errors';
import type { SessionCatalog, SessionCatalogIdentity } from '../session/catalog';
import { planImHandoff, type ImHandoffPlan } from '../session/im-handoff';
import type { SessionStore } from '../session/store';
import type { WorkspaceStore } from '../workspace/store';

export interface StartRunFlowInput {
  scopeId: string;
  /** Inherit workspace and fork initial context, without sharing execution or writes. */
  originScopeId?: string;
  scope: ScopeContext;
  prompt: string;
  attachments: AgentAttachment[];
  access: AccessDecision;
  capability: AgentCapability;
  profileConfig: ProfileConfig;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  executor: RunExecutor;
  /** Supplied only by the admitted IM entrypoint, never by jobs or meetings. */
  im?: {
    profileDir: string;
    agy?: { adapter: AgentAdapter; selection: AgyModelSelection };
    stillAuthorized(): boolean;
  };
  now: number;
  stopGraceMs?: number;
  nowait?: boolean;
  observability?: {
    profile: string;
    agent: string;
    source: string;
    stage: string;
  };
}

export type RunFlowRejectCode =
  | WorkingDirectoryRejectReason
  | RunPolicyReject['rejectReason']['code']
  | RunRejectedCode
  | 'handoff-unavailable';

export type StartRunFlowResult =
  | {
      ok: true;
      execution: RunExecution;
      policy: RunPolicyAllow;
      cwdRealpath: string;
      resumeFrom?: string;
      imHandoff?: ImHandoffPlan;
    }
  | {
      ok: false;
      rejectReason: {
        code: RunFlowRejectCode;
        userVisible: string;
      };
      workspace?: WorkingDirectoryResolveResult;
    };

export interface RecordRunSessionEventInput {
  scopeId: string;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  capability: AgentCapability;
  policy: RunPolicyAllow;
  event: AgentEvent;
}

export async function startRunFlow(input: StartRunFlowInput): Promise<StartRunFlowResult> {
  const requestedCwd =
    input.workspaces.cwdFor(input.originScopeId ?? input.scopeId) ?? input.profileConfig.workspaces.default ?? '';
  const workspace = await resolveWorkingDirectory(requestedCwd);
  if (!workspace.ok) {
    return {
      ok: false,
      rejectReason: {
        code: workspace.reason,
        userVisible: workspace.userVisible,
      },
      workspace,
    };
  }

  const policy = evaluateRunPolicy({
    scope: input.scope,
    attachments: input.attachments,
    prompt: input.prompt,
    requestedCwd,
    cwdRealpath: workspace.cwdRealpath,
    access: input.access,
    capability: input.capability,
    profileConfig: input.profileConfig,
    now: input.now,
    codexHome: input.profileConfig.codex?.codexHome,
    inheritCodexHome: input.profileConfig.codex?.inheritCodexHome,
  });
  if (!policy.ok) {
    return {
      ok: false,
      rejectReason: policy.rejectReason,
      workspace,
    };
  }

  const { agentKind, preferences, codex } = input.profileConfig;
  const chatId = 'chatId' in input.scope ? input.scope.chatId : undefined;
  const im = input.scope.source === 'im' && !input.originScopeId && chatId ? input.im : undefined;
  const agy = im?.agy;
  if (agy && (!allowsAgy(input.profileConfig) || !codex || !input.sessionCatalog
    || !isAgyModel(agy.selection?.model) || typeof agy.selection?.reasoningEffort !== 'string'
    || !agy.selection.reasoningEffort.trim() || !['owner', 'allowed-admin'].includes(input.access.reason)
    || input.attachments.some(a => a.kind !== 'image' || a.decision !== 'accepted' || !a.path))) {
    return { ok: false, workspace, rejectReason: { code: 'access-denied',
      userVisible: '当前会话权限或图片校验未通过，本次未发送给 AGY。' } };
  }

  let resumeFrom: string | undefined;
  let sessionId: string | undefined;
  let threadId: string | undefined;
  let forkSession = false;
  const identity: SessionCatalogIdentity = {
    scopeId: input.scopeId,
    agentId: agy ? 'agy' : input.capability.agentId,
    cwdRealpath: workspace.cwdRealpath,
    policyFingerprint: policy.policyFingerprint,
  };
  const scopes = [input.scopeId];
  if (input.originScopeId && input.originScopeId !== input.scopeId) scopes.push(input.originScopeId);
  for (const scopeId of scopes) {
    const catalogEntry = input.sessionCatalog?.activeFor({ ...identity, scopeId });
    if (catalogEntry?.agentId === 'claude' || catalogEntry?.agentId === 'agy') {
      sessionId = catalogEntry.sessionId;
      resumeFrom = sessionId;
    } else if (catalogEntry?.agentId === 'codex') {
      threadId = catalogEntry.threadId;
      resumeFrom = threadId;
    }
    if (!resumeFrom && input.capability.agentId === 'claude') {
      resumeFrom = input.sessions.resumeFor(scopeId, workspace.cwdRealpath);
      sessionId = resumeFrom;
      const stale = input.sessions.getRaw(scopeId);
      if (scopeId === input.scopeId && !resumeFrom && stale?.cwd && stale.cwd !== workspace.cwdRealpath) {
        input.sessions.clear(scopeId);
      }
    }
    if (resumeFrom) {
      forkSession = scopeId !== input.scopeId;
      break;
    }
  }

  let imHandoff: ImHandoffPlan | undefined;
  if (im && codex && chatId && input.sessionCatalog && agentKind === 'codex') {
    try {
      imHandoff = await planImHandoff({ catalog: input.sessionCatalog, identity, codex,
        scope: { chatId, threadId: input.scope.threadId }, profileDir: im.profileDir, prompt: policy.prompt,
      });
    } catch (err) {
      return { ok: false, workspace, rejectReason: { code: 'handoff-unavailable',
        userVisible: err instanceof Error ? err.message : '无法接续此前会话，本次未启动。' } };
    }
  }
  let execution: RunExecution;
  try {
    execution = await input.executor.submit({
      scopeId: input.scopeId,
      policy: imHandoff ? { ...policy, prompt: imHandoff.prompt } : policy,
      ...(im ? { stillAuthorized: () => im.stillAuthorized() && (imHandoff?.current() ?? true) } : {}),
      adapter: agy?.adapter,
      sessionId,
      threadId,
      forkSession,
      ...(agy ? { model: agy.selection.model, reasoningEffort: agy.selection.reasoningEffort }
        : resolveRunModel(agentKind, preferences, chatId)),
      serviceTier: !agy && agentKind === 'codex' ? chatServiceTier(preferences, chatId) : undefined,
      images:
        input.capability.agentId === 'codex'
          ? policy.attachments
              .filter((attachment) => attachment.kind === 'image' && attachment.decision === 'accepted')
              .map((attachment) => attachment.path)
              .filter((path): path is string => Boolean(path))
          : undefined,
      stopGraceMs: input.stopGraceMs,
      nowait: input.nowait,
      observability: input.observability,
    });
  } catch (err) {
    if (err instanceof RunRejected) {
      return {
        ok: false,
        rejectReason: {
          code: err.code,
          userVisible:
            err.code === 'reconnect-in-progress'
              ? '当前 bot 正在重连，稍后会继续处理新消息。'
              : err.code === 'run-already-active'
                ? '当前会话已有运行在执行，请稍后再试或先停止当前运行。'
              : '当前无法发起运行，请稍后重试。',
        },
        workspace,
      };
    }
    throw err;
  }

  return {
    ok: true,
    execution,
    policy,
    cwdRealpath: workspace.cwdRealpath,
    ...(resumeFrom ? { resumeFrom } : {}),
    ...(imHandoff ? { imHandoff } : {}),
  };
}

export function recordRunSessionEvent(input: RecordRunSessionEventInput): void {
  if (input.event.type !== 'system') return;
  if (input.capability.agentId === 'claude' && input.event.sessionId) {
    const cwdRealpath = input.event.cwd ?? input.policy.cwdRealpath;
    input.sessions.set(input.scopeId, input.event.sessionId, cwdRealpath);
    input.sessionCatalog?.upsertActive({
      scopeId: input.scopeId,
      agentId: 'claude',
      cwdRealpath,
      policyFingerprint: input.policy.policyFingerprint,
      sessionId: input.event.sessionId,
    });
    return;
  }
  if (input.capability.agentId === 'codex' && input.event.threadId) {
    input.sessionCatalog?.upsertActive({
      scopeId: input.scopeId,
      agentId: 'codex',
      cwdRealpath: input.policy.cwdRealpath,
      policyFingerprint: input.policy.policyFingerprint,
      threadId: input.event.threadId,
    });
  }
}
