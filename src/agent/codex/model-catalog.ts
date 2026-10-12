import { createInterface } from 'node:readline';
import { join } from 'node:path';
import type { CodexConfig } from '../../config/profile-schema';
import { mergeProcessEnv, spawnProcess } from '../../platform/spawn';
import type { AgentModelCatalog } from '../models';

/** Read the native selector without creating a thread or starting an inference. */
export function readCodexModelCatalog(
  config: CodexConfig, cwd: string, profileStateDir: string,
): Promise<AgentModelCatalog> {
  return new Promise((resolve, reject) => {
    const home = config.codexHome
      ?? (config.inheritCodexHome === false ? join(profileStateDir, 'codex-home') : process.env.CODEX_HOME);
    const child = spawnProcess(config.binaryPath, ['app-server', '--stdio'], {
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
            catalog.models.push({ model: model.model, modelProvider: provider,
              efforts, defaultEffort: model.defaultReasoningEffort,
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
