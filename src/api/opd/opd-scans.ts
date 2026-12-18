import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { PRIVATE_DIR } from '../../service/record-access.service';
import { EXT_FOR_TYPE, type SniffedType } from '../../service/upload-safety';

// Photos of a doctor's handwritten OPD note sheet, taken in the mobile app.
//
// Stored on this hospital's server in a PRIVATE folder (never under the public
// /files mount), one folder per appointment, so no database table is needed:
//   <OPD_SCAN_DIR>/<appointmentId>/<epoch ms>-<24 hex>.<ext>
// The epoch prefix orders the pages; the random part makes names unguessable.
// They are served only through the logged-in OPD endpoints. Include this
// folder in the server backup: the files are not in the database.

export const OPD_SCAN_DIR = process.env.OPD_SCAN_DIR || path.join(PRIVATE_DIR, 'opd-scans');

/** Pages per visit, and per upload. */
export const MAX_PAGES_PER_VISIT = 20;
export const MAX_PAGES_PER_UPLOAD = 10;
export const MAX_PAGE_BYTES = 15 * 1024 * 1024;

const NAME_RE = /^(\d{13})-[a-f0-9]{24}\.(jpg|png|webp|heic)$/;

const CONTENT_TYPE: Record<string, string> = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', heic: 'image/heic' };

export interface OpdScanPage {
  /** File name — the id the app uses to fetch or delete the page. */
  id: string;
  uploadedAt: string;
  bytes: number;
}

/** A stored page's name is ours only if it matches exactly — no paths, no other files. */
export function isScanName(name: string): boolean {
  return NAME_RE.test(name);
}

function visitDir(appointmentId: number): string {
  if (!Number.isInteger(appointmentId) || appointmentId <= 0) throw new Error('Invalid appointment id');
  return path.join(OPD_SCAN_DIR, String(appointmentId));
}

/** The visit's pages, oldest first. Empty when there are none (or the folder is missing). */
export function listScans(appointmentId: number): OpdScanPage[] {
  let names: string[];
  try {
    names = fs.readdirSync(visitDir(appointmentId));
  } catch {
    return [];
  }
  return names
    .filter(isScanName)
    .sort()
    .map((id) => {
      let bytes = 0;
      try {
        bytes = fs.statSync(path.join(visitDir(appointmentId), id)).size;
      } catch {
        /* removed meanwhile */
      }
      return { id, uploadedAt: new Date(Number(id.slice(0, 13))).toISOString(), bytes };
    });
}

/** Write one already type-checked page. `seq` keeps pages of one upload in order. */
export function saveScan(appointmentId: number, buffer: Buffer, type: SniffedType, seq = 0, now = Date.now()): OpdScanPage {
  const dir = visitDir(appointmentId);
  fs.mkdirSync(dir, { recursive: true });
  const ext = EXT_FOR_TYPE[type].slice(1);
  const id = `${now + seq}-${crypto.randomBytes(12).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(dir, id), buffer);
  return { id, uploadedAt: new Date(now + seq).toISOString(), bytes: buffer.length };
}

/** Disk path + content type of a stored page, or null if the name is not one of ours or it is gone. */
export function scanFile(appointmentId: number, id: string): { filePath: string; contentType: string } | null {
  if (!isScanName(id)) return null;
  const filePath = path.join(visitDir(appointmentId), id);
  if (!fs.existsSync(filePath)) return null;
  return { filePath, contentType: CONTENT_TYPE[id.split('.').pop() as string] };
}

/** Remove a page. False if it was not there. */
export function deleteScan(appointmentId: number, id: string): boolean {
  const f = scanFile(appointmentId, id);
  if (!f) return false;
  fs.unlinkSync(f.filePath);
  return true;
}
