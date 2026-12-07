import fs from 'fs';
import path from 'path';
import { randomToken, safeStem, EXT_FOR_TYPE, SniffedType } from './upload-safety';

/**
 * Local file storage — write uploads to the server's PDF_STORAGE_DIR and serve
 * them through the existing `app.use('/files', express.static(PDF_STORAGE_DIR))`
 * mount (see src/index.ts). Same pattern as estimation/NABH PDFs.
 *
 * Replaces the old basic-ftp uploads to an external host (which hardcoded FTP
 * credentials in source). Files now live on the API server only.
 *
 * URL forms:
 *   relativeUrl — `/files/<subdir>/<file>`. Use for things the in-app frontend
 *                 renders (it resolves against the API origin).
 *   absoluteUrl — `${PUBLIC_BASE_URL}/files/<subdir>/<file>`. Use when an
 *                 EXTERNAL consumer must fetch the file (e.g. WhatsApp pulling
 *                 an image by URL). Falls back to relativeUrl if PUBLIC_BASE_URL
 *                 is unset.
 */

const STORAGE_DIR = process.env.PDF_STORAGE_DIR || '/var/www/docminds/pdfs';
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');

export interface StoredFile {
  fileName: string;
  /** Absolute path on the local filesystem. */
  filePath: string;
  /** `/files/<subdir>/<file>` — resolve against the API origin. */
  relativeUrl: string;
  /** `${PUBLIC_BASE_URL}/files/...`, or relativeUrl if PUBLIC_BASE_URL unset. */
  absoluteUrl: string;
}

/** Strip anything that isn't filename-safe (no path separators, no traversal). */
export const sanitizeFileName = (name: string): string =>
  path
    .basename(name)
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '') || 'file';

const buildResult = (subdir: string, fileName: string, filePath: string): StoredFile => {
  const relativeUrl = `/files/${subdir}/${fileName}`;
  return {
    fileName,
    filePath,
    relativeUrl,
    absoluteUrl: PUBLIC_BASE_URL ? `${PUBLIC_BASE_URL}${relativeUrl}` : relativeUrl,
  };
};

const ensureDir = (subdir: string): string => {
  const dir = path.join(STORAGE_DIR, subdir);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

/** Write a buffer (e.g. multer memoryStorage `file.buffer`) to local storage. */
export const saveBufferToStorage = (
  buffer: Buffer,
  subdir: string,
  fileName: string
): StoredFile => {
  const safeName = sanitizeFileName(fileName);
  const dir = ensureDir(subdir);
  const filePath = path.join(dir, safeName);
  fs.writeFileSync(filePath, buffer);
  return buildResult(subdir, safeName, filePath);
};

/**
 * Disk path of a file stored here, from its `/files/<subdir>/<file>` URL (or
 * `${PUBLIC_BASE_URL}/files/...`). Null for anything else — remote URLs, or a
 * path that would escape the storage directory.
 */
export const resolveStoredFilePath = (url: string | null | undefined): string | null => {
  if (!url) return null;
  let rel = String(url).trim();
  if (PUBLIC_BASE_URL && rel.startsWith(PUBLIC_BASE_URL)) rel = rel.slice(PUBLIC_BASE_URL.length);
  if (!rel.startsWith('/files/')) return null;
  const root = path.resolve(STORAGE_DIR);
  let relPath: string;
  try {
    relPath = decodeURIComponent(rel.slice('/files/'.length));
  } catch {
    return null;
  }
  const full = path.resolve(root, relPath);
  return full.startsWith(root + path.sep) ? full : null;
};

/**
 * Full https link for a `/files/...` path. Uses PUBLIC_BASE_URL; without it,
 * falls back to the request's own origin (trust proxy is on, so nginx's
 * X-Forwarded-Proto/Host are honoured), and finally to the relative path.
 * Full links matter: the mobile app and external websites can't resolve
 * `/files/...` against our origin.
 */
export const fileUrl = (relativeUrl: string, req?: { protocol?: string; get?: (h: string) => string | undefined }): string => {
  if (PUBLIC_BASE_URL) return `${PUBLIC_BASE_URL}${relativeUrl}`;
  const host = req?.get?.('host');
  return host ? `${req?.protocol ?? 'https'}://${host}${relativeUrl}` : relativeUrl;
};

/**
 * Save an uploaded file (already type-checked by the caller) on this server
 * under `<subdir>/<random>-<name><ext>` and return its full link. Replaces the
 * old uploads to the shared GCS bucket — clinical files now stay on the
 * hospital's own server, like estimation PDFs.
 */
export const saveUploadToServer = (
  buffer: Buffer,
  subdir: string,
  originalName: string | null | undefined,
  type: SniffedType,
  req?: Parameters<typeof fileUrl>[1],
): StoredFile & { url: string } => {
  const safeSubdir = subdir.split('/').map((p) => sanitizeFileName(p)).filter(Boolean).join('/');
  const name = `${randomToken()}-${safeStem(originalName)}${EXT_FOR_TYPE[type]}`;
  const stored = saveBufferToStorage(buffer, safeSubdir, name);
  return { ...stored, url: fileUrl(stored.relativeUrl, req) };
};

/**
 * Copy a file already on disk (e.g. a formidable/puppeteer temp file) into
 * local storage. The source is removed afterwards. Copy (not rename) because
 * the temp file may live on a different volume.
 */
export const saveFileToStorage = (
  srcPath: string,
  subdir: string,
  fileName: string
): StoredFile => {
  const safeName = sanitizeFileName(fileName);
  const dir = ensureDir(subdir);
  const filePath = path.join(dir, safeName);
  fs.copyFileSync(srcPath, filePath);
  try {
    fs.unlinkSync(srcPath);
  } catch {
    /* temp cleanup is best-effort */
  }
  return buildResult(subdir, safeName, filePath);
};
