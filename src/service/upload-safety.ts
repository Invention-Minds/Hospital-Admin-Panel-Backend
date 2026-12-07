import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';

/**
 * Upload hardening helpers — decide a file's type from its first bytes (never
 * from the client's filename or Content-Type), and give stored files names an
 * outsider cannot guess. Used for everything written under the public /files
 * folder (served directly by nginx) and the shared GCS bucket.
 */

export type SniffedType =
  | 'application/pdf'
  | 'image/jpeg'
  | 'image/png'
  | 'image/webp'
  | 'image/gif'
  | 'image/heic'
  | 'video/mp4'
  | 'video/webm';

const HEIC_BRANDS = /^(heic|heix|hevc|heim|heis|mif1|msf1)$/;

/** The file's real type from its magic bytes, or null when it is none we accept. */
export function sniffFileType(buf: Buffer | null | undefined): SniffedType | null {
  if (!buf || buf.length < 4) return null;
  if (buf.toString('latin1', 0, 5) === '%PDF-') return 'application/pdf';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.toString('latin1', 0, 4) === 'GIF8') return 'image/gif';
  if (buf.length >= 12 && buf.toString('latin1', 4, 8) === 'ftyp') {
    return HEIC_BRANDS.test(buf.toString('latin1', 8, 12)) ? 'image/heic' : 'video/mp4';
  }
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video/webm';
  return null;
}

export const EXT_FOR_TYPE: Record<SniffedType, string> = {
  'application/pdf': '.pdf',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/heic': '.heic',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
};

/** Common allowlists. */
export const IMAGE_TYPES: SniffedType[] = ['image/jpeg', 'image/png', 'image/webp', 'image/heic'];
export const DOCUMENT_TYPES: SniffedType[] = ['application/pdf', ...IMAGE_TYPES];

/** Sniffed type if it is in `allowed`, else null. */
export function allowedType(buf: Buffer | null | undefined, allowed: readonly SniffedType[]): SniffedType | null {
  const t = sniffFileType(buf);
  return t && allowed.includes(t) ? t : null;
}

/** 96 bits of randomness, hex — makes a stored file name unguessable. */
export const randomToken = (): string => crypto.randomBytes(12).toString('hex');

/** Filename-safe stem from a client-supplied name (no extension, no path, ≤ 60 chars). */
export function safeStem(name: string | null | undefined, fallback = 'file'): string {
  const base = String(name ?? '').split(/[\\/]/).pop() ?? '';
  const stem = base.replace(/\.[^.]*$/, '');
  const clean = stem.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 60);
  return clean || fallback;
}

/**
 * Express middleware for multer memoryStorage routes: 400 unless every
 * uploaded file's bytes match one of `allowed`. Place right after
 * `upload.single/array/fields(...)`. No file at all is left to the handler.
 */
export const requireFileTypes =
  (allowed: readonly SniffedType[]) =>
  (req: Request, res: Response, next: NextFunction): void => {
    const list: Express.Multer.File[] = [];
    if (req.file) list.push(req.file);
    if (Array.isArray(req.files)) list.push(...req.files);
    else if (req.files && typeof req.files === 'object') {
      for (const arr of Object.values(req.files)) list.push(...arr);
    }
    for (const f of list) {
      if (!allowedType(f.buffer, allowed)) {
        res.status(400).json({ message: 'Unsupported file type', allowed });
        return;
      }
    }
    next();
  };

/**
 * Object/file name: `<prefix>/<random>-<stem><ext>` — the random part makes it
 * unguessable, the extension always comes from the sniffed type.
 */
export function randomObjectName(prefix: string, originalName: string | null | undefined, type: SniffedType): string {
  const p = prefix.replace(/\/+$/, '');
  return `${p ? p + '/' : ''}${randomToken()}-${safeStem(originalName)}${EXT_FOR_TYPE[type]}`;
}
