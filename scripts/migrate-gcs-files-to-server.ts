/// <reference path="../global.d.ts" />
/**
 * One-off: bring JMRH files that were uploaded to the shared GCS bucket
 * (MLC photos/signatures/proof, LAMA/DAMA signatures, e-signatures, lab
 * reports, incident evidence, quality photos …) onto THIS server, the same
 * way estimation PDFs are stored, and rewrite the links in the database.
 *
 * How it works
 *   1. Scans every text and JSON column of every table for links of the form
 *      https://storage.googleapis.com/<bucket>/<object>   (bucket: GCS_BUCKET,
 *      default rashtrotthana_bucket). Signature links are copied into many
 *      rows by the e-sign component, so no hand-kept column list is used.
 *   2. Downloads each object ONCE and saves it under PDF_STORAGE_DIR in the
 *      same folder path (mlc/12/photos/ …) with a random, unguessable name.
 *      The file type is taken from its bytes; unknown types are saved as .bin.
 *   3. Replaces the link in each row with ${PUBLIC_BASE_URL}/files/… — text
 *      columns only if the value is unchanged since it was read.
 *   Nothing is deleted from the bucket. A CSV of every change (old → new) is
 *   written to a private folder in the home directory for rollback.
 *
 * Dry run (default): reads only — counts rows, distinct files, and how many
 * files no longer exist in the bucket (already deleted by the old cleanup):
 *   npx ts-node scripts/migrate-gcs-files-to-server.ts
 * Apply:
 *   PUBLIC_BASE_URL=https://docmindsjmrh.imapps.in npx ts-node scripts/migrate-gcs-files-to-server.ts --apply
 * Safe to re-run: migrated links no longer match.
 */

import 'dotenv/config';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Prisma, PrismaClient } from '@prisma/client';
import bucket from '../src/config/googeCloudStorage';
import { saveBufferToStorage } from '../src/service/local-file-store';
import { sniffFileType, EXT_FOR_TYPE, randomToken, safeStem } from '../src/service/upload-safety';

const prisma = new PrismaClient();
const APPLY = process.argv.includes('--apply');
const BUCKET = process.env.GCS_BUCKET || bucket.name;
const BASE = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
const NEEDLE = `storage.googleapis.com/${BUCKET}/`;
const LINK_RE = new RegExp(`https?://storage\\.googleapis\\.com/${BUCKET.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/([^\\s"'<>)\\]]+)`, 'g');
const JSON_SCAN_MAX_ROWS = Number(process.env.JSON_SCAN_MAX_ROWS) || 500_000;
const OFFICE_EXT: Record<string, string> = { '.doc': '.doc', '.docx': '.docx', '.xls': '.xls', '.xlsx': '.xlsx', '.txt': '.txt', '.csv': '.csv' };

type Hit = { model: string; delegate: string; idField: string; id: unknown; field: string; kind: 'String' | 'Json'; value: unknown };
const hits: Hit[] = [];
const objects = new Map<string, string | null>(); // object path → new /files URL (null = missing in bucket)

const delegateOf = (model: string) => model.charAt(0).toLowerCase() + model.slice(1);

function linksIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(LINK_RE)) out.push(decodeURIComponent(m[1]));
  return out;
}

async function scan() {
  for (const m of Prisma.dmmf.datamodel.models) {
    const idField = m.fields.find((f) => f.isId)?.name;
    if (!idField) continue;
    const delegate = (prisma as any)[delegateOf(m.name)];
    if (!delegate) continue;
    for (const f of m.fields) {
      if (f.kind !== 'scalar' || f.isList) continue;
      try {
        await scanField(m.name, delegate, idField, f.name, f.type);
      } catch (e: any) {
        // Schema ahead of the database (a migration not applied yet): skip that column/table.
        if (e?.code === 'P2022' || e?.code === 'P2021') {
          console.warn(`  ! skipped ${m.name}.${f.name}: not in this database (${e.code})`);
          continue;
        }
        throw e;
      }
    }
  }
  for (const h of hits) {
    const text = h.kind === 'String' ? String(h.value) : JSON.stringify(h.value);
    for (const obj of linksIn(text)) if (!objects.has(obj)) objects.set(obj, '');
  }
}

/** Collect rows of one column that contain a bucket link. */
async function scanField(model: string, delegate: any, idField: string, field: string, type: string) {
  const push = (r: any, kind: Hit['kind']) =>
    hits.push({ model, delegate: delegateOf(model), idField, id: r[idField], field, kind, value: r[field] });

  if (type === 'String') {
    const rows = await delegate.findMany({
      where: { [field]: { contains: NEEDLE } },
      select: { [idField]: true, [field]: true },
    });
    for (const r of rows) push(r, 'String');
    return;
  }
  if (type !== 'Json') return;

  const total = await delegate.count();
  if (total > JSON_SCAN_MAX_ROWS) {
    console.warn(`  ! skipped ${model}.${field} (${total} rows > JSON_SCAN_MAX_ROWS)`);
    return;
  }
  let cursor: unknown = undefined;
  for (;;) {
    const rows: any[] = await delegate.findMany({
      take: 1000,
      ...(cursor !== undefined ? { skip: 1, cursor: { [idField]: cursor } } : {}),
      orderBy: { [idField]: 'asc' },
      select: { [idField]: true, [field]: true },
    });
    if (!rows.length) break;
    for (const r of rows) {
      if (r[field] != null && JSON.stringify(r[field]).includes(NEEDLE)) push(r, 'Json');
    }
    cursor = rows[rows.length - 1][idField];
  }
}

/** Download one object and store it locally; returns its new full URL, or null if gone. */
async function migrateObject(obj: string): Promise<string | null> {
  const file = bucket.file(obj);
  const [exists] = await file.exists();
  if (!exists) return null;
  if (!APPLY) return 'dry-run';
  const [buf] = await file.download();
  const sniffed = sniffFileType(buf);
  const origExt = path.extname(obj).toLowerCase();
  const ext = sniffed ? EXT_FOR_TYPE[sniffed] : OFFICE_EXT[origExt] ?? '.bin';
  const dir = path.posix.dirname(obj) === '.' ? 'gcs' : path.posix.dirname(obj);
  const stored = saveBufferToStorage(buf, dir, `${randomToken()}-${safeStem(path.posix.basename(obj))}${ext}`);
  return `${BASE}${stored.relativeUrl}`;
}

function replaceLinks(text: string): string {
  return text.replace(LINK_RE, (whole, p1: string) => {
    const to = objects.get(decodeURIComponent(p1));
    return to && to !== 'dry-run' ? to : whole;
  });
}

async function main() {
  console.log(`${APPLY ? 'APPLY' : 'DRY RUN'} — bucket ${BUCKET} → ${process.env.PDF_STORAGE_DIR || '/var/www/docminds/pdfs'}`);
  if (APPLY && !/^https:\/\//.test(BASE)) {
    console.error('Set PUBLIC_BASE_URL (e.g. https://docmindsjmrh.imapps.in) — the mobile app needs full links.');
    process.exit(1);
  }
  await scan();
  const byField = new Map<string, number>();
  for (const h of hits) byField.set(`${h.model}.${h.field}`, (byField.get(`${h.model}.${h.field}`) ?? 0) + 1);
  console.log(`\nRows with bucket links: ${hits.length}`);
  for (const [k, n] of [...byField].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(6)}  ${k}`);
  console.log(`Distinct files referenced: ${objects.size}`);

  let missing = 0, done = 0;
  for (const obj of objects.keys()) {
    try {
      const to = await migrateObject(obj);
      objects.set(obj, to);
      if (to === null) missing++; else done++;
    } catch (e) {
      objects.set(obj, null);
      missing++;
      console.warn(`  ! ${obj}: ${(e as Error).message}`);
    }
  }
  console.log(`Files ${APPLY ? 'copied to server' : 'still in bucket'}: ${done}   missing from bucket: ${missing}`);
  if (missing) console.log('  (missing = already deleted, e.g. by the old 7-day cleanup — those links are left unchanged)');

  if (!APPLY) {
    console.log('\nNothing changed. Re-run with --apply (and PUBLIC_BASE_URL set) to copy files and rewrite links.');
    return;
  }

  const log: string[] = ['model,id,field,old,new'];
  let updated = 0;
  for (const h of hits) {
    if (h.kind === 'String') {
      const next = replaceLinks(String(h.value));
      if (next === h.value) continue;
      const r = await (prisma as any)[h.delegate].updateMany({ where: { [h.idField]: h.id, [h.field]: h.value }, data: { [h.field]: next } });
      if (r.count === 1) { updated++; log.push([h.model, h.id, h.field, h.value, next].map(csv).join(',')); }
    } else {
      const before = JSON.stringify(h.value);
      const next = replaceLinks(before);
      if (next === before) continue;
      await (prisma as any)[h.delegate].update({ where: { [h.idField]: h.id }, data: { [h.field]: JSON.parse(next) } });
      updated++;
      log.push([h.model, h.id, h.field, before, next].map(csv).join(','));
    }
  }
  const outDir = path.join(os.homedir(), `docminds-gcs-migration-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const out = path.join(outDir, 'changes.csv');
  fs.writeFileSync(out, log.join('\n'), { mode: 0o600 });
  console.log(`\nRows updated: ${updated}. Rollback log: ${out}`);
}

const csv = (v: unknown) => `"${String(v).replace(/"/g, '""')}"`;

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
