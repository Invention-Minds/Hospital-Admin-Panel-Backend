/// <reference path="../global.d.ts" />
/**
 * One-off: make files ALREADY in the public /files folder (PDF_STORAGE_DIR,
 * served by nginx without login) unguessable. New files get random names since
 * the Batch 2 security fix; this handles what was written before it.
 *
 *   • Estimation PDFs  estimations/Estimation_<id>.pdf      → Estimation_<id>_<random>.pdf
 *                      and EstimationDetails.pdfLink updated (only if unchanged)
 *   • Doctor signatures doctor_signs/doctor_<id>_<ts>.<ext> → doctor_<id>_<random>.<ext>
 *                      and Doctor.signUrl updated (only if unchanged)
 *   • Estimation PDFs on disk that no row points to, old NABH audit packs
 *     (nabh-audit-*.json without a random suffix) and old dashboard screenshots
 *     (images/dashboard-*.png) are MOVED (not deleted) to a private archive
 *     folder in the home directory (mode 700). Nothing links to them any more.
 *
 * Dry run (default) only reads and prints counts:
 *   npx ts-node scripts/randomize-public-file-names.ts
 * Apply (renames/moves, updates rows, writes a rollback CSV in the archive folder):
 *   npx ts-node scripts/randomize-public-file-names.ts --apply
 * Safe to re-run: already-randomized names are skipped.
 */

import 'dotenv/config';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const APPLY = process.argv.includes('--apply');
const STORAGE_DIR = path.resolve(process.env.PDF_STORAGE_DIR || '/var/www/docminds/pdfs');
const RANDOM_SUFFIX = /[_-][0-9a-f]{24}\.[a-z0-9]+$/i;
const token = () => crypto.randomBytes(12).toString('hex');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const ARCHIVE_DIR = path.join(os.homedir(), `docminds-files-archive-${stamp}`);

type LogRow = { kind: string; from: string; to: string; row: string };
const log: LogRow[] = [];

/** Disk path for a `/files/...` URL, only if it stays inside STORAGE_DIR. */
function diskPath(url: string | null): string | null {
  if (!url) return null;
  const i = url.indexOf('/files/');
  if (i < 0) return null;
  const full = path.resolve(STORAGE_DIR, decodeURIComponent(url.slice(i + '/files/'.length)));
  return full.startsWith(STORAGE_DIR + path.sep) ? full : null;
}

function ensureArchive() {
  if (!fs.existsSync(ARCHIVE_DIR)) fs.mkdirSync(ARCHIVE_DIR, { recursive: true, mode: 0o700 });
}

/** Move across volumes safely (copy + unlink). */
function moveFile(src: string, dst: string) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  fs.unlinkSync(src);
}

async function estimations() {
  const rows = await prisma.estimationDetails.findMany({
    where: { pdfLink: { contains: '/files/estimations/' } },
    select: { estimationId: true, pdfLink: true },
  });
  let renamed = 0, missing = 0, already = 0;
  const referenced = new Set<string>();
  for (const r of rows) {
    const p = diskPath(r.pdfLink);
    if (!p) continue;
    if (RANDOM_SUFFIX.test(p)) { already++; referenced.add(p); continue; }
    if (!fs.existsSync(p)) { missing++; continue; }
    const dst = p.replace(/\.pdf$/i, `_${token()}.pdf`);
    const newLink = r.pdfLink!.slice(0, r.pdfLink!.indexOf('/files/')) + '/files/' + path.relative(STORAGE_DIR, dst).split(path.sep).join('/');
    referenced.add(dst);
    renamed++;
    if (!APPLY) continue;
    fs.renameSync(p, dst);
    const res = await prisma.estimationDetails.updateMany({
      where: { estimationId: r.estimationId, pdfLink: r.pdfLink },
      data: { pdfLink: newLink },
    });
    if (res.count !== 1) { fs.renameSync(dst, p); renamed--; continue; } // row changed meanwhile — undo
    log.push({ kind: 'estimation', from: p, to: dst, row: r.estimationId });
  }

  // Unreferenced guessable PDFs on disk → archive.
  const dir = path.join(STORAGE_DIR, 'estimations');
  let orphans = 0;
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir)) {
      const full = path.join(dir, f);
      if (!f.toLowerCase().endsWith('.pdf') || RANDOM_SUFFIX.test(f) || referenced.has(full)) continue;
      // Still referenced under its old name by a row we could not rename? keep.
      if (rows.some((r) => diskPath(r.pdfLink) === full)) continue;
      orphans++;
      if (APPLY) { ensureArchive(); const dst = path.join(ARCHIVE_DIR, 'estimations', f); moveFile(full, dst); log.push({ kind: 'estimation-orphan', from: full, to: dst, row: '' }); }
    }
  }
  console.log(`Estimation PDFs: ${renamed} to rename, ${already} already random, ${missing} missing on disk, ${orphans} unreferenced to archive`);
}

async function doctorSigns() {
  const rows = await prisma.doctor.findMany({
    where: { signUrl: { contains: '/files/doctor_signs/' } },
    select: { id: true, signUrl: true },
  });
  let renamed = 0, missing = 0;
  for (const r of rows) {
    const p = diskPath(r.signUrl);
    if (!p || RANDOM_SUFFIX.test(p)) continue;
    if (!fs.existsSync(p)) { missing++; continue; }
    const ext = path.extname(p);
    const dst = path.join(path.dirname(p), `doctor_${r.id}_${token()}${ext}`);
    const newUrl = r.signUrl!.slice(0, r.signUrl!.indexOf('/files/')) + '/files/doctor_signs/' + path.basename(dst);
    renamed++;
    if (!APPLY) continue;
    fs.renameSync(p, dst);
    const res = await prisma.doctor.updateMany({ where: { id: r.id, signUrl: r.signUrl }, data: { signUrl: newUrl } });
    if (res.count !== 1) { fs.renameSync(dst, p); renamed--; continue; }
    log.push({ kind: 'doctor-sign', from: p, to: dst, row: String(r.id) });
  }
  console.log(`Doctor signatures: ${renamed} to rename, ${missing} missing on disk`);
}

function archiveByPattern(label: string, subdir: string, pattern: RegExp) {
  const dir = path.join(STORAGE_DIR, subdir);
  if (!fs.existsSync(dir)) { console.log(`${label}: folder not present`); return; }
  let n = 0;
  for (const f of fs.readdirSync(dir)) {
    if (!pattern.test(f) || RANDOM_SUFFIX.test(f)) continue;
    n++;
    if (APPLY) { ensureArchive(); const dst = path.join(ARCHIVE_DIR, subdir || 'root', f); moveFile(path.join(dir, f), dst); log.push({ kind: label, from: path.join(dir, f), to: dst, row: '' }); }
  }
  console.log(`${label}: ${n} to archive`);
}

async function main() {
  console.log(`${APPLY ? 'APPLY' : 'DRY RUN'} — storage dir: ${STORAGE_DIR}`);
  if (!fs.existsSync(STORAGE_DIR)) { console.error('Storage dir not found — set PDF_STORAGE_DIR.'); process.exit(1); }
  await estimations();
  await doctorSigns();
  archiveByPattern('NABH audit packs', '', /^nabh-audit-.*\.json$/);
  archiveByPattern('Dashboard screenshots', 'images', /^dashboard-.*\.png$/);
  if (APPLY && log.length) {
    ensureArchive();
    const csv = ['kind,from,to,row', ...log.map((l) => [l.kind, l.from, l.to, l.row].map((v) => `"${v.replace(/"/g, '""')}"`).join(','))].join('\n');
    const out = path.join(ARCHIVE_DIR, 'changes.csv');
    fs.writeFileSync(out, csv, { mode: 0o600 });
    console.log(`\n${log.length} changes. Rollback log: ${out}`);
  } else if (!APPLY) {
    console.log('\nNothing changed. Re-run with --apply to rename/move.');
  }
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
