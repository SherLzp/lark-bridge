import { createInterface } from 'node:readline';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { CodexConfig } from '../../config/profile-schema';
import { mergeProcessEnv, spawnProcess } from '../../platform/spawn';
import type { AgentModelCatalog, ModelRoute } from '../models';

const REASONING_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const FEATURE_PAGE_SIZE = 200;

/** Opt in to a configured provider without replacing Codex's native/default catalog. */
async function appendLocalProviderModels(catalog: AgentModelCatalog, home: string): Promise<void> {
  const seen = new Set(catalog.models.map(entry => entry.model));
  for (const provider of catalog.providers) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(provider)) continue;
    const path = join(home, 'model-catalogs', `${provider}.json`);
    try {
      const file = await stat(path);
      if (!file.isFile() || file.size > 2 * 1024 * 1024) continue;
      const entries = JSON.parse(await readFile(path, 'utf8'))?.models;
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        const model = entry?.slug;
        if (entry?.visibility !== 'list' || typeof model !== 'string'
          || !/^[a-zA-Z0-9][a-zA-Z0-9._:/()\-]{0,159}$/.test(model) || seen.has(model)) continue;
        if (!Array.isArray(entry.supported_reasoning_levels)) continue;
        const efforts: unknown[] = entry.supported_reasoning_levels.map((level: { effort?: unknown } | null) => level?.effort);
        const defaultEffort = entry.default_reasoning_level;
        if (!efforts.every((effort): effort is string => typeof effort === 'string' && REASONING_EFFORTS.has(effort))
          || !efforts.includes(defaultEffort)) continue;
        catalog.models.push({ model, modelProvider: provider, modelCatalog: path, efforts, defaultEffort });
        seen.add(model);
      }
    } catch {
      // Optional local catalogs can't take the default model selector offline.
    }
  }
}

/** Read the native selector without creating a thread or starting an inference. */
export function readCodexModelCatalog(
  config: CodexConfig, cwd: string, profileStateDir: string,
  speedRoute?: ModelRoute,
): Promise<AgentModelCatalog> {
  const home = config.codexHome
    ?? (config.inheritCodexHome === false ? join(profileStateDir, 'codex-home') : process.env.CODEX_HOME);
  return new Promise<AgentModelCatalog>((resolve, reject) => {
    const child = spawnProcess(config.binaryPath, [
      'app-server', '--stdio',
      ...(speedRoute?.model ? ['-c', `model=${JSON.stringify(speedRoute.model)}`] : []),
      ...(speedRoute?.modelProvider ? ['-c', `model_provider=${JSON.stringify(speedRoute.modelProvider)}`] : []),
      ...(speedRoute?.modelCatalog ? ['-c', `model_catalog_json=${JSON.stringify(speedRoute.modelCatalog)}`] : []),
    ], {
      cwd, env: mergeProcessEnv(process.env, home ? { CODEX_HOME: home } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const lines = createInterface({ input: child.stdout! });
    const catalog: AgentModelCatalog = { models: [], providers: [] };
    const featureCursors = new Set<string>();
    const modelCursors = new Set<string>();
    let provider = 'openai';
    let modelCatalog: string | undefined;
    let id = 0;
    let method = '';
    let finished = false;
    const timer = setTimeout(() => finish(new Error('Codex model discovery timed out')), 15_000);
    function finish(error?: Error) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      lines.close();
      child.stdin!.end();
      child.kill();
      const killTimer = setTimeout(() => child.kill('SIGKILL'), 1_000);
      killTimer.unref();
      child.once('close', () => clearTimeout(killTimer));
      if (error) reject(error);
      else resolve(catalog);
    }
    function request(nextMethod: string, params: object) {
      method = nextMethod;
      child.stdin!.write(JSON.stringify({ id: ++id, method, params }) + '\n');
    }
    child.on('error', () => finish(new Error('Cannot start Codex model discovery')));
    child.stdin!.on('error', () => finish(new Error('Codex model discovery pipe closed')));
    child.once('close', () => finish(new Error('Codex model discovery exited early')));
    // Never log config/read or stderr: provider configuration can contain secrets.
    child.stderr!.resume();
    lines.on('line', (line) => {
      try {
        const response = JSON.parse(line);
        if (response.id !== id || finished) return;
        if (response.error || !response.result) throw new Error('Codex model discovery failed');
        const result = response.result;
        if (method === 'initialize') {
          child.stdin!.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n');
          request('config/read', { includeLayers: false, cwd });
        } else if (method === 'config/read') {
          provider = result.config?.model_provider ?? 'openai';
          modelCatalog = result.config?.model_catalog_json ?? undefined;
          if (typeof provider !== 'string' || (modelCatalog !== undefined && typeof modelCatalog !== 'string')) {
            throw new Error('Invalid Codex model configuration');
          }
          catalog.providers = ['openai', ...Object.keys(result.config?.model_providers ?? {})];
          if (typeof result.config?.model === 'string') catalog.defaultModel = result.config.model;
          if (speedRoute) request('experimentalFeature/list', { limit: FEATURE_PAGE_SIZE });
          else request('model/list', { limit: 100, includeHidden: false });
        } else if (method === 'experimentalFeature/list') {
          if (!Array.isArray(result.data)) throw new Error('Invalid Codex feature list');
          catalog.enabledSpeeds ??= [];
          for (const feature of result.data) {
            if (feature?.enabled !== true) continue;
            if (feature.name === 'fast_mode') catalog.enabledSpeeds.push('fast');
            if (feature.name === 'ultrafast_mode') catalog.enabledSpeeds.push('ultrafast');
          }
          const cursor = result.nextCursor;
          if (cursor == null) {
            request('model/list', { limit: 100, includeHidden: false });
          } else {
            if (typeof cursor !== 'string' || !cursor || featureCursors.has(cursor)) {
              throw new Error('Invalid Codex feature pagination');
            }
            featureCursors.add(cursor);
            request('experimentalFeature/list', { limit: FEATURE_PAGE_SIZE, cursor });
          }
        } else {
          if (!Array.isArray(result.data)) throw new Error('Invalid Codex model list');
          for (const model of result.data) {
            if (model.hidden) continue;
            const efforts = model.supportedReasoningEfforts?.map((entry: { reasoningEffort: string }) => entry.reasoningEffort);
            if (typeof model.model !== 'string' || !model.model.trim()
              || !Array.isArray(efforts) || !efforts.every((effort) => typeof effort === 'string')
              || typeof model.defaultReasoningEffort !== 'string'
              || !efforts.includes(model.defaultReasoningEffort)) {
              throw new Error('Invalid Codex model metadata');
            }
            if (model.isDefault === true) catalog.defaultModel ??= model.model;
            const tiers = Array.isArray(model.serviceTiers)
              ? model.serviceTiers.map((tier: { id?: unknown } | null) => tier?.id)
              : Array.isArray(model.additionalSpeedTiers)
                ? model.additionalSpeedTiers.map((tier: unknown) => tier === 'fast' ? 'priority' : tier)
                : undefined;
            catalog.models.push({ model: model.model, modelProvider: provider,
              efforts, defaultEffort: model.defaultReasoningEffort,
              ...(tiers ? { serviceTiers: tiers.filter((tier: unknown): tier is string => typeof tier === 'string') } : {}),
              ...(modelCatalog ? { modelCatalog } : {}) });
          }
          if (result.nextCursor) {
            if (typeof result.nextCursor !== 'string' || modelCursors.has(result.nextCursor)) {
              throw new Error('Invalid Codex model pagination');
            }
            modelCursors.add(result.nextCursor);
            request('model/list', { limit: 100, includeHidden: false, cursor: result.nextCursor });
          } else finish();
        }
      } catch {
        finish(new Error('Cannot read Codex models and reasoning efforts'));
      }
    });
    request('initialize', { clientInfo: { name: 'lark_model_selector', version: '1' } });
  }).then(async catalog => {
    if (!speedRoute) await appendLocalProviderModels(catalog, home ?? join(homedir(), '.codex'));
    return catalog;
  });
}
