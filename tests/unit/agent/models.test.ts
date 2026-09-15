import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MODEL,
  isDefaultModel,
  modelLabel,
  modelRouteNotice,
  normalizeModelSelection,
  resolveModelArg,
  resolveRunModel,
  supportedModels,
} from '../../../src/agent/models.js';

describe('agent model catalog', () => {
  it('offers a distinct catalog per agent kind, each led by the default sentinel', () => {
    const claude = supportedModels('claude');
    const codex = supportedModels('codex');
    expect(claude[0]?.value).toBe(DEFAULT_MODEL);
    expect(codex[0]?.value).toBe(DEFAULT_MODEL);
    expect(claude.map((m) => m.value)).toContain('claude-opus-4-8');
    expect(codex.map((m) => m.value)).toContain('gpt-5-codex');
    expect(claude.map((m) => m.value)).not.toContain('gpt-5-codex');
  });

  it('treats unset and the default sentinel as "use agent default"', () => {
    expect(isDefaultModel(undefined)).toBe(true);
    expect(isDefaultModel('')).toBe(true);
    expect(isDefaultModel(DEFAULT_MODEL)).toBe(true);
    expect(isDefaultModel('claude-opus-4-8')).toBe(false);
  });

  it('coerces unknown / cross-agent selections back to the default option', () => {
    expect(normalizeModelSelection('claude', 'claude-opus-4-8')).toBe('claude-opus-4-8');
    // A Codex model left over after switching a profile to Claude is invalid.
    expect(normalizeModelSelection('claude', 'gpt-5-codex')).toBe(DEFAULT_MODEL);
    expect(normalizeModelSelection('claude', undefined)).toBe(DEFAULT_MODEL);
  });

  it('resolves the --model argument, omitting it for the default', () => {
    expect(resolveModelArg('claude', 'claude-sonnet-5')).toBe('claude-sonnet-5');
    expect(resolveModelArg('claude', DEFAULT_MODEL)).toBeUndefined();
    expect(resolveModelArg('claude', undefined)).toBeUndefined();
    // Cross-agent value → no flag rather than a broken model.
    expect(resolveModelArg('codex', 'claude-opus-4-8')).toBeUndefined();
  });

  it('labels a stored value using the picker option text', () => {
    expect(modelLabel('claude', 'claude-opus-4-8')).toBe('Opus 4.8（最新）');
    expect(modelLabel('claude', DEFAULT_MODEL)).toContain('跟随默认');
  });
});

describe('per-chat provider isolation', () => {
  it('selects only the explicitly bound chat and rejects incomplete overrides', () => {
    const preferences = { model: 'o3', chatModelOverrides: {
      oc_ds: { model: 'deepseek-flash', modelProvider: 'deepseek_native', reasoningEffort: 'max',
        modelCatalog: '/home/sher/.codex/models.json' },
    } };
    expect(resolveRunModel('codex', preferences, 'oc_ds')).toEqual(preferences.chatModelOverrides.oc_ds);
    expect(resolveRunModel('codex', preferences, 'oc_other')).toEqual({ model: 'o3' });
    expect(() => resolveRunModel('claude', preferences, 'oc_ds')).toThrow();
    expect(() => resolveRunModel('codex', { chatModelOverrides: { oc_bad: { model: 'x', modelProvider: '' } } }, 'oc_bad')).toThrow();
    expect(() => resolveRunModel('codex', { chatModelOverrides: {
      oc_bad: { model: 'x', modelProvider: 'p', modelCatalog: ' ' },
    } }, 'oc_bad')).toThrow();
  });

  it('states the active route so a routed chat does not echo the subscription model', () => {
    const route = { model: 'deepseek-flash', modelProvider: 'deepseek_native', reasoningEffort: 'max' };
    expect(modelRouteNotice(route, false, '跟随默认（不指定）')).toContain('deepseek-flash');
    expect(modelRouteNotice(route, false, '跟随默认（不指定）')).toContain('deepseek_native');
    expect(modelRouteNotice({ model: 'o3' }, true, '跟随默认（不指定）')).toContain('o3');
    expect(modelRouteNotice({ model: 'o3' }, false, '跟随默认（不指定）')).toBeUndefined();
  });
});
