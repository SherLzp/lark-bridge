import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { StdioRpc } from '../../src/agent/stdio-rpc';

it('uses the official CLI for only the configured workspace memory notes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-memory-test-'));
  const workspace = join(root, 'work');
  const vault = join(workspace, 'docs');
  const binary = join(root, 'obsidian');
  let rpc: StdioRpc | undefined;
  try {
    await mkdir(join(vault, 'memory'), { recursive: true });
    await writeFile(join(vault, 'memory', 'note.md'), 'fixture');
    await writeFile(join(root, 'outside.md'), 'outside');
    if (process.platform !== 'win32') await symlink(join(root, 'outside.md'), join(vault, 'memory', 'linked.md'));
    await writeFile(binary, `#!/usr/bin/env node
const [vault, method, ...args] = process.argv.slice(2);
if (vault !== 'vault=docs') process.exit(1);
if (method === 'vault') console.log(${JSON.stringify(vault)});
else if (method === 'read' && args[0] === 'path=memory/note.md') console.log('CLI read receipt');
else if (method === 'search:context' && args.includes('path=memory')) console.log(JSON.stringify([
  { file: 'memory/note.md' }, { file: 'outside.md' }, { file: 'memory/linked.md' },
]));
else process.exit(1);
`);
    await chmod(binary, 0o700);
    rpc = new StdioRpc(process.execPath, [
      fileURLToPath(new URL('../../bin/agy-obsidian-mcp.mjs', import.meta.url)), workspace, 'docs',
    ], { cwd: workspace, env: { ...process.env, PATH: root + delimiter + process.env.PATH } });
    await rpc.request('initialize', { protocolVersion: '2024-11-05' });
    const { tools } = await rpc.request('tools/list');
    expect(tools).toMatchObject([{ name: 'search_memory' }, { name: 'read_memory' }]);
    const call = (name: string, args: object) => rpc!.request('tools/call', { name, arguments: args });
    expect(await call('search_memory', { query: 'context' })).toMatchObject({
      content: [{ type: 'text', text: '["memory/note.md"]' }],
    });
    expect(await call('read_memory', { path: 'memory/note.md' })).toMatchObject({
      content: [{ type: 'text', text: 'CLI read receipt' }],
    });
    for (const path of ['../outside.md', 'memory/../outside.md', 'memory/linked.md']) {
      expect(await call('read_memory', { path })).toMatchObject({ isError: true });
    }
    expect(await call('write_memory', { path: 'memory/note.md' })).toMatchObject({ isError: true });
  } finally {
    rpc?.close();
    await rpc?.exited;
    await rm(root, { recursive: true, force: true });
  }
});
