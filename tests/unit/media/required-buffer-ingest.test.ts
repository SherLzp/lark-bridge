import { readFile, stat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { LarkChannel } from '@larksuite/channel';
import { afterEach, expect, it } from 'vitest';
import { MediaCache } from '../../../src/media/cache';
import { createTmpProfile } from '../../helpers/tmp-profile';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map((f) => f())); });

it('stores required buffers by content hash, not their untrusted filenames', async () => {
  const tmp = await createTmpProfile(); cleanups.push(tmp.cleanup);
  const cache = new MediaCache({} as LarkChannel, join(tmp.profile, 'media'));
  const attachments = await cache.ingestRequired([
    { content: Buffer.from('content'), mime: 'text/plain', originalName: '../../outside.txt' },
    { content: Buffer.from('image'), mime: 'image/png', originalName: 'image.png' },
  ]);
  expect(attachments.map((a) => [a.kind, a.requiredness, a.decision])).toEqual([
    ['file', 'required', 'accepted'], ['image', 'required', 'accepted'],
  ]);
  expect(await readFile(attachments[0]!.absPath, 'utf8')).toBe('content');
  expect(attachments[0]!.absPath).toMatch(/media\/[0-9a-f]{64}\.txt$/);
  expect((await stat(attachments[0]!.absPath)).mode & 0o777).toBe(0o600);
  expect(attachments[0]?.sourceMessageId).toBeUndefined();
});

it('returns rejection evidence without persisting any part of an incomplete input batch', async () => {
  const tmp = await createTmpProfile(); cleanups.push(tmp.cleanup);
  const root = join(tmp.profile, 'media');
  const cache = new MediaCache({} as LarkChannel, root);
  const attachments = await cache.ingestRequired([
    { content: Buffer.from('good'), mime: 'text/plain' },
    { content: Buffer.from('oversized'), mime: 'image/png' },
  ], { imageMaxBytes: 2 });
  expect(attachments[1]).toMatchObject({ requiredness: 'required', decision: 'rejected', rejectionReason: 'image-too-large' });
  expect(await readdir(root).catch(() => [])).toEqual([]);
});
