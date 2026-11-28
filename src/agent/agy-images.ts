import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_ATTACHMENT_POLICY, type AttachmentPolicyOptions } from '../media/attachment';
import { AgentInputRejected } from './types';

// Keep the base64 ACP frame bounded, independently of the on-disk cache budget.
const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;
const CACHED_IMAGE = /^([a-f0-9]{64})\.(jpg|png|webp|gif)$/;
const MIME = { jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' } as const;
type ImageFormat = keyof typeof MIME;
type ImageMime = typeof MIME[ImageFormat];
export type AgyImageBlock =
  | { type: 'image'; mimeType: ImageMime; data: string }
  | { type: 'resource_link'; uri: string; name: string; mimeType: ImageMime; size: number };

export class AgyImageError extends AgentInputRejected {}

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

async function verifyAsset(handle: FileHandle, size: number, hash: string, format: ImageFormat, inline: boolean): Promise<Buffer | undefined> {
  const digest = createHash('sha256');
  const header = Buffer.alloc(12);
  const chunk = Buffer.alloc(Math.min(size, 128 * 1024));
  const data = inline ? Buffer.alloc(size) : undefined;
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, size - offset), offset);
    if (!bytesRead) throw unavailable();
    const bytes = chunk.subarray(0, bytesRead);
    if (offset < header.length) bytes.copy(header, offset);
    data?.set(bytes, offset);
    digest.update(bytes);
    offset += bytesRead;
  }
  // Read at most one byte past the admitted size, even if the file grows.
  const extra = await handle.read(chunk, 0, 1, size);
  if (extra.bytesRead || digest.digest('hex') !== hash || !matchesImageBytes(header, format)) throw unavailable();
  return data;
}

function overPolicy(): AgyImageError {
  return new AgyImageError('agy_image_limit', '这批图片超过当前会话的附件数量或大小限制。请分批发送。');
}

/** Opens only normalized assets in the profile's cache and verifies the
 * exact original. Large images use a local file reference, without copying
 * the image into a JSON frame or widening the native workspace's permissions. */
export async function encodeAgyImages(paths: readonly string[], options: {
  mediaDir?: string;
  links: boolean;
  policy?: AttachmentPolicyOptions;
}): Promise<AgyImageBlock[]> {
  if (!paths.length) return [];
  try {
    if (!options.mediaDir) throw unavailable();
    const root = await realpath(options.mediaDir);
    const policy = options.policy ?? DEFAULT_ATTACHMENT_POLICY;
    if (paths.length > policy.maxCount) throw overPolicy();
    let totalBudget = policy.maxBytes;
    let inlineBudget = MAX_INLINE_IMAGE_BYTES;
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
        if (stat.size > Math.min(policy.imageMaxBytes, policy.maxFileBytes, totalBudget)) throw overPolicy();
        const inline = stat.size <= inlineBudget;
        if (!inline && !options.links) {
          throw new AgyImageError('agy_image_link_unsupported', '当前 AGY 接口不支持这批大图的原件引用。请分开发，或作为文件发送。');
        }
        const format = match[2] as ImageFormat;
        const data = await verifyAsset(handle, stat.size, match[1]!, format, inline);
        const mimeType = MIME[format];
        if (data) {
          blocks.push({ type: 'image', mimeType, data: data.toString('base64') });
          inlineBudget -= stat.size;
        } else {
          blocks.push({ type: 'resource_link', uri: pathToFileURL(file).href, name, mimeType, size: stat.size });
        }
        totalBudget -= stat.size;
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
