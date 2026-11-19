import { createInterface } from 'node:readline';
import { join } from 'node:path';
import type { CodexConfig } from '../../config/profile-schema';
import { mergeProcessEnv, spawnProcess } from '../../platform/spawn';
import type { AgentModelCatalog, ModelRoute } from '../models';

/** Read the native selector without creating a thread or starting an inference. */
export function readCodexModelCatalog(
  config: CodexConfig, cwd: string, profileStateDir: string,
  speedRoute?: ModelRoute,
): Promise<AgentModelCatalog> {
  return new Promise((resolve, reject) => {
    const home = config.codexHome
      ?? (config.inheritCodexHome === false ? join(profileStateDir, 'codex-home') : process.env.CODEX_HOME);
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
    const cursors = new Set<string>();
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
          if (speedRoute) request('experimentalFeature/list', { limit: 200 });
          else request('model/list', { limit: 100, includeHidden: false });
        } else if (method === 'experimentalFeature/list') {
          if (!Array.isArray(result.data)) throw new Error('Invalid Codex feature list');
          catalog.enabledSpeeds = [];
          for (const feature of result.data) {
            if (feature?.enabled !== true) continue;
            if (feature.name === 'fast_mode') catalog.enabledSpeeds.push('fast');
            if (feature.name === 'ultrafast_mode') catalog.enabledSpeeds.push('ultrafast');
          }
          request('model/list', { limit: 100, includeHidden: false });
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
            if (typeof result.nextCursor !== 'string' || cursors.has(result.nextCursor)) {
              throw new Error('Invalid Codex model pagination');
            }
            cursors.add(result.nextCursor);
            request('model/list', { limit: 100, includeHidden: false, cursor: result.nextCursor });
          } else finish();
        }
      } catch {
        finish(new Error('Cannot read Codex models and reasoning efforts'));
      }
    });
    request('initialize', { clientInfo: { name: 'lark_model_selector', version: '1' } });
  });
}
