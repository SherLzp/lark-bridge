import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';

// Keep the base64 ACP frame bounded, independently of the on-disk cache budget.
const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;
const CACHED_IMAGE = /^([a-f0-9]{64})\.(jpg|png|webp|gif)$/;
const MIME = { jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' } as const;
type ImageFormat = keyof typeof MIME;
export type AgyImageBlock = { type: 'image'; mimeType: typeof MIME[ImageFormat]; data: string };

export class AgyImageError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function unavailable(): AgyImageError {
  return new AgyImageError('agy_image_unavailable', '图片缓存不可用或已变化，本次未发给 AGY。请重新发送图片。');
}

function matchesImageBytes(bytes: Buffer, format: ImageFormat): boolean {
  switch (format) {
    case 'jpg': return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case 'png': return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    case 'gif': return ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6));
    case 'webp': return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  }
}

/** Opens only normalized assets in the profile's cache and verifies the
 * original content hash before handing any bytes to the native agent. */
export async function encodeAgyImages(paths: readonly string[], mediaDir?: string): Promise<AgyImageBlock[]> {
  if (!paths.length) return [];
  try {
    if (!mediaDir) throw unavailable();
    const root = await realpath(mediaDir);
    let budget = MAX_INLINE_IMAGE_BYTES;
    const blocks: AgyImageBlock[] = [];
    for (const path of paths) {
      const name = basename(path);
      const match = CACHED_IMAGE.exec(name);
      if (!match || !isAbsolute(path) || await realpath(dirname(path)) !== root) throw unavailable();
      const file = join(root, name);
      if (!(await lstat(file)).isFile()) throw unavailable();
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size < 1) throw unavailable();
        if (stat.size > budget) throw new AgyImageError('agy_image_limit', 'AGY 单轮内联图片总计最多 5 MiB。请分开发，或作为文件发送。');
        // Read at most one byte past the known size, even if the file grows.
        const bytes = Buffer.alloc(stat.size + 1);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        const data = bytes.subarray(0, offset);
        const format = match[2] as ImageFormat;
        if (offset !== stat.size || createHash('sha256').update(data).digest('hex') !== match[1]
          || !matchesImageBytes(data, format)) throw unavailable();
        blocks.push({ type: 'image', mimeType: MIME[format], data: data.toString('base64') });
        budget -= offset;
      } finally {
        await handle.close();
      }
    }
    return blocks;
  } catch (error) {
    if (error instanceof AgyImageError) throw error;
    throw unavailable();
  }
}
