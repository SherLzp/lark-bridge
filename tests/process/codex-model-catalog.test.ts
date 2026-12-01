import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readCodexModelCatalog } from '../../src/agent/codex/model-catalog';

const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe('native Codex model discovery', () => {
  it('paginates, filters hidden models, preserves the configured catalog, and never starts a turn', async () => {
    const fixture = await fakeServer('ok');
    const catalog = await readCodexModelCatalog({ binaryPath: fixture.binary, inheritCodexHome: false }, fixture.root, fixture.root);
    expect(catalog.providers).toEqual(['openai', 'custom']);
    expect(catalog.models).toEqual(['first', 'second'].map(model => ({
      model, modelProvider: 'custom', efforts: ['high'], defaultEffort: 'high',
      modelCatalog: '/configured/models.json',
    })));
    const rows = (await readFile(fixture.record, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(rows[0].home).toBe(join(fixture.root, 'codex-home'));
    expect(rows.map(row => row.method)).toEqual(['initialize', 'initialized', 'config/read', 'model/list', 'model/list']);
    expect(rows.at(-1).params).toMatchObject({ cursor: 'page-2', includeHidden: false });
    expect(rows.find(row => row.method === 'config/read').params.cwd).toBe(fixture.root);
  });

  it.each(['error', 'exit', 'malformed', 'repeat'])('fails closed on %s', async mode => {
    const fixture = await fakeServer(mode);
    await expect(readCodexModelCatalog({ binaryPath: fixture.binary }, fixture.root, fixture.root)).rejects.toThrow(mode === 'exit' ? 'exited early' : 'Cannot read Codex');
  });

  it('collects speed flags across feature pages before reading the model pages', async () => {
    const fixture = await fakeServer('ok');
    const catalog = await readCodexModelCatalog({ binaryPath: fixture.binary }, fixture.root, fixture.root,
      { model: 'first', modelProvider: 'custom' });
    expect(catalog.enabledSpeeds).toEqual(['fast', 'ultrafast']);
    expect(catalog.models.map(model => model.model)).toEqual(['first', 'second']);
    const rows = (await readFile(fixture.record, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(rows.slice(3).map(row => [row.method, row.params.cursor])).toEqual([
      ['experimentalFeature/list', undefined], ['experimentalFeature/list', 'page-2'],
      ['model/list', undefined], ['model/list', 'page-2'],
    ]);
  });

  it.each(['repeat-feature', 'malformed-feature'])('fails closed on %s pagination', async mode => {
    const fixture = await fakeServer(mode);
    await expect(readCodexModelCatalog({ binaryPath: fixture.binary }, fixture.root, fixture.root,
      { model: 'first', modelProvider: 'custom' })).rejects.toThrow('Cannot read Codex');
  });

  it('times out a silent server', async () => {
    const fixture = await fakeServer('silent');
    vi.useFakeTimers();
    const pending = readCodexModelCatalog({ binaryPath: fixture.binary }, fixture.root, fixture.root);
    const assertion = expect(pending).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(15_000);
    await assertion;
  });
});

async function fakeServer(mode: string) {
  const root = await mkdtemp(join(tmpdir(), 'codex-model-discovery-'));
  roots.push(root);
  const record = join(root, 'requests.jsonl');
  const binary = join(root, 'codex.cjs');
  await writeFile(binary, `#!/usr/bin/env node
const { createInterface } = require('node:readline');
const { appendFileSync } = require('node:fs');
const mode = ${JSON.stringify(mode)};
createInterface({ input: process.stdin }).on('line', line => {
  const r = JSON.parse(line);
  appendFileSync(${JSON.stringify(record)}, JSON.stringify({ ...r, home: process.env.CODEX_HOME }) + '\\n');
  if (mode === 'silent' || !('id' in r)) return;
  if (mode === 'exit') process.exit(1);
  if (mode === 'error') return console.log(JSON.stringify({ id: r.id, error: { message: 'private provider error' } }));
  let result = {};
  if (r.method === 'config/read') result = { config: { model_provider: 'custom',
    model_providers: { custom: { api_key: 'DO_NOT_RETURN' } }, model_catalog_json: '/configured/models.json' } };
  if (r.method === 'experimentalFeature/list') result = {
    data: [{ name: r.params.cursor ? 'ultrafast_mode' : 'fast_mode', enabled: true }],
    nextCursor: mode === 'malformed-feature' ? 2 : !r.params.cursor || mode === 'repeat-feature' ? 'page-2' : null,
  };
  if (r.method === 'model/list') result = { data: [
    { model: r.params.cursor ? 'second' : 'first', defaultReasoningEffort: 'high',
      supportedReasoningEfforts: mode === 'malformed' ? null : [{ reasoningEffort: 'high' }] },
    { model: 'hidden', hidden: true },
  ], nextCursor: !r.params.cursor || mode === 'repeat' ? 'page-2' : null };
  console.log(JSON.stringify({ id: r.id, result }));
});
`);
  await chmod(binary, 0o700);
  return { root, record, binary };
}
