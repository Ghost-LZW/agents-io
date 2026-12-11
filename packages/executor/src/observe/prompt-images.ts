import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { basename, extname, isAbsolute } from 'node:path';
import { EXEC_BLOB_LIMITS, type ContentBlock, type ItemMedia } from '@agents-io/protocol';

/**
 * Puts an image a prompt carried into the host's blob store (HX-13): its `sha256:` ref when it will
 * be there (the executor pushes it, exec-wire `blob.put`), else undefined (no host takes pushes, or
 * the deployment keeps prompt images by reference: `observe.promptImages: "reference"`).
 */
export type PutBlob = (bytes: Uint8Array, mime: string, name?: string) => string | undefined;

/** An image in a prompt as a transcript gives it: inline (`data`, base64; or a `data:` URL), or a file on this machine. */
export interface PromptImage {
  mime?: string;
  path?: string;
  data?: string;
}

const EXT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
};

const DATA_URL = /^data:([^;,]+)?(?:;[^,]*)?;base64,/;

function sniff(b: Uint8Array): string | undefined {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return undefined;
}

/** A local image file's bytes, when it is a regular file no larger than a blob may be; else undefined. */
function readImageFile(path: string): Uint8Array | undefined {
  if (!isAbsolute(path) || !EXT_MIME[extname(path).toLowerCase()]) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const st = fstatSync(fd);
    if (!st.isFile() || st.size === 0 || st.size > EXEC_BLOB_LIMITS.maxPutBytes) return undefined;
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    return off === st.size ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function bytesOf(img: PromptImage): { bytes: Uint8Array; mime?: string } | undefined {
  if (typeof img.data === 'string' && img.data) {
    const m = DATA_URL.exec(img.data);
    const b64 = m ? img.data.slice(m[0].length) : img.data;
    // Base64 length → decoded size: one larger than a blob may be is not decoded at all.
    if (Math.floor((b64.length * 3) / 4) > EXEC_BLOB_LIMITS.maxPutBytes) return undefined;
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) return undefined;
    return { bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), ...(m?.[1] ? { mime: m[1] } : {}) };
  }
  if (img.path) {
    const bytes = readImageFile(img.path);
    return bytes ? { bytes } : undefined;
  }
  return undefined;
}

/**
 * A prompt's images (HX-13): each whose bytes this machine has (inline, or a local file) and `put`
 * takes becomes an `image` block with its ref (`ItemSummary.content`), the rest stay references
 * (`ItemSummary.media`, `source: "user"`: mime, path, approximate size; never the bytes). Without
 * `put`, all stay references.
 */
export function promptImages(images: readonly PromptImage[], put?: PutBlob): { content: ContentBlock[]; media: ItemMedia[] } {
  const content: ContentBlock[] = [];
  const media: ItemMedia[] = [];
  for (const img of images) {
    const got = put ? bytesOf(img) : undefined;
    if (got) {
      const mime = (img.mime || got.mime || (img.path ? EXT_MIME[extname(img.path).toLowerCase()] : undefined) || sniff(got.bytes) || 'application/octet-stream').toLowerCase();
      const name = img.path ? basename(img.path) : undefined;
      const ref = mime.startsWith('image/') ? put!(got.bytes, mime, name) : undefined;
      if (ref && content.length < 16) {
        content.push({ type: 'image', ref, mime, ...(name ? { name } : {}) });
        continue;
      }
    }
    const data = typeof img.data === 'string' && img.data ? img.data.replace(DATA_URL, '') : undefined;
    const bytes = data ? Math.floor((data.length * 3) / 4) : undefined;
    const mime = img.mime ?? (typeof img.data === 'string' ? DATA_URL.exec(img.data)?.[1] : undefined);
    media.push({ kind: 'image', source: 'user', ...(mime ? { mime } : {}), ...(img.path ? { path: img.path } : {}), ...(bytes !== undefined ? { bytes } : {}) });
  }
  return { content, media };
}
