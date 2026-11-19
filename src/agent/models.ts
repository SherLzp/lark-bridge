import type { AppPreferences, CodexServiceTier } from '../config/schema';
import type { AgentKind } from '../config/profile-schema';

/**
 * Sentinel selection meaning "don't pass `--model`; let the agent CLI /
 * account decide". Kept as a real option value (rather than empty string)
 * because Feishu's `select_static` requires `initial_option` to match one of
 * the option `value`s exactly and rejects an empty string.
 */
export const DEFAULT_MODEL = 'default';

export interface ModelOption {
  /**
   * Stored in `preferences.model` and forwarded to the agent's `--model`
   * flag. `DEFAULT_MODEL` is special-cased to omit the flag entirely.
   */
  value: string;
  /** Human-facing label shown in the `/config` picker. */
  label: string;
}

/**
 * Claude Code models. Pinned to concrete version ids (Claude Code's `--model`
 * accepts the full model-id string, not just the `opus`/`sonnet` aliases) so
 * the picker names an exact model. Add new ids here when a generation ships;
 * `opusplan` is kept as the one alias with no versioned equivalent (it runs
 * Opus for planning and Sonnet for execution).
 */
const CLAUDE_MODELS: ModelOption[] = [
  { value: DEFAULT_MODEL, label: '跟随默认（不指定）' },
  { value: 'claude-opus-4-8', label: 'Opus 4.8（最新）' },
  { value: 'claude-opus-4-7', label: 'Opus 4.7' },
  { value: 'claude-sonnet-5', label: 'Sonnet 5（最新）' },
  { value: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
  { value: 'claude-haiku-4-5', label: 'Haiku 4.5（最新）' },
  { value: 'opusplan', label: 'Opus Plan（规划用 Opus，执行用 Sonnet）' },
];

/** Codex CLI models. Forwarded to `codex exec --model`. */
const CODEX_MODELS: ModelOption[] = [
  { value: DEFAULT_MODEL, label: '跟随默认（不指定）' },
  { value: 'gpt-5-codex', label: 'GPT-5 Codex' },
  { value: 'gpt-5', label: 'GPT-5' },
  { value: 'o3', label: 'o3' },
];

/** The model picker options for a profile's agent kind. */
export function supportedModels(agentKind: AgentKind): ModelOption[] {
  return agentKind === 'codex' ? CODEX_MODELS : CLAUDE_MODELS;
}

/** True when the selection means "use the agent default" (no `--model`). */
export function isDefaultModel(value: string | undefined): boolean {
  return !value || value === DEFAULT_MODEL;
}

/**
 * Coerce a stored model preference into a value guaranteed to be one of the
 * current agent's picker options — Feishu's `select_static` requires
 * `initial_option` to match an option value exactly. Unknown / cross-agent
 * values (e.g. a Claude alias left over after switching a profile to Codex)
 * fall back to {@link DEFAULT_MODEL}.
 */
export function normalizeModelSelection(
  agentKind: AgentKind,
  value: string | undefined,
): string {
  if (isDefaultModel(value)) return DEFAULT_MODEL;
  return supportedModels(agentKind).some((m) => m.value === value)
    ? (value as string)
    : DEFAULT_MODEL;
}

/**
 * Resolve the concrete model string to hand the agent, or `undefined` to omit
 * the `--model` flag. Cross-agent / unknown values are treated as "default".
 */
export function resolveModelArg(
  agentKind: AgentKind,
  value: string | undefined,
): string | undefined {
  const normalized = normalizeModelSelection(agentKind, value);
  return normalized === DEFAULT_MODEL ? undefined : normalized;
}

/** Picker label for a stored value, for display in the saved-config card. */
export function modelLabel(agentKind: AgentKind, value: string | undefined): string {
  const normalized = normalizeModelSelection(agentKind, value);
  return supportedModels(agentKind).find((m) => m.value === normalized)?.label ?? normalized;
}

export interface ModelRoute {
  model?: string;
  modelProvider?: string;
  reasoningEffort?: string;
  modelCatalog?: string;
}

/** An explicit route must never silently fall back to the subscription provider. */
export function resolveRunModel(agentKind: AgentKind, preferences: AppPreferences, chatId?: string): ModelRoute {
  const route = chatId ? preferences.chatModelOverrides?.[chatId] : undefined;
  if (!route) return { model: resolveModelArg(agentKind, preferences.model) };
  if (agentKind !== 'codex' || !route.model?.trim() || !route.modelProvider?.trim()
    || (route.reasoningEffort !== undefined && !route.reasoningEffort.trim())
    || (route.modelCatalog !== undefined && !route.modelCatalog.trim())) {
    throw new Error('Invalid per-chat Codex model route; refusing default-provider fallback');
  }
  return { model: route.model, modelProvider: route.modelProvider,
    ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
    ...(route.modelCatalog ? { modelCatalog: route.modelCatalog } : {}) };
}

/**
 * Prompt note telling the agent which model actually serves this conversation.
 * A routed chat reads its own config file, which only describes the account
 * default, so without this the agent reports the subscription model it is not
 * running on. Also used on a user-driven model switch.
 */
export function modelRouteNotice(
  route: ModelRoute,
  modelSwitched: boolean,
  defaultLabel: string,
): string | undefined {
  if (!modelSwitched && !route.modelProvider) return undefined;
  return (modelSwitched
    ? `用户刚把本会话使用的模型切换为「${route.model ?? defaultLabel}」。`
    : `本会话由运营配置固定路由到「${route.model}」(${route.modelProvider})。`) +
    '之前的对话里可能提到别的模型,请以当前模型为准;若被问到你用的是什么模型,据此回答。';
}

/** Native model-selector metadata exposed by an adapter, without provider secrets. */
export interface AgentModelChoice extends ModelRoute {
  model: string;
  modelProvider: string;
  efforts: string[];
  defaultEffort: string;
  serviceTiers?: string[];
}

export interface AgentModelCatalog {
  models: AgentModelChoice[];
  providers: string[];
  defaultModel?: string;
  enabledSpeeds?: CodexSpeed[];
}

export type CodexSpeed = 'fast' | 'ultrafast';

export function serviceTierMode(tier: unknown): CodexSpeed | 'default' | undefined {
  if (tier === 'priority' || tier === 'fast') return 'fast';
  if (tier === 'ultrafast' || tier === 'default') return tier;
  return undefined;
}

export function chatServiceTier(preferences: AppPreferences, chatId?: string): CodexServiceTier | undefined {
  const tier = chatId ? preferences.chatServiceTiers?.[chatId] : undefined;
  return serviceTierMode(tier) ? tier : undefined;
}

export function speedLabel(tier?: CodexServiceTier): string {
  switch (serviceTierMode(tier)) {
    case 'ultrafast': return 'Ultra Fast';
    case 'fast': return 'Fast';
    case 'default': return '标准速度';
    default: return '跟随 Codex 默认';
  }
}
