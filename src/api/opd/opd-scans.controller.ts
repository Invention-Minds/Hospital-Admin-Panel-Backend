import fs from 'fs';
import type { Request, Response } from 'express';
import moment from 'moment-timezone';
import sharp from 'sharp';
import { auditLog } from '../../service/app-audit';
import { allowedType, IMAGE_TYPES } from '../../service/upload-safety';
import prisma from '../../service/prisma-client';
import { loadOwnAppointment } from './doctor-opd-mobile.controller';
import { deleteScan, listScans, MAX_PAGES_PER_VISIT, saveScan, scanFile } from './opd-scans';

// Doctor mobile app — photos of the handwritten OPD note sheet (see opd-scans.ts).
// Same access rule as the rest of /my-queue/:appointmentId: the visit's own
// doctor (users without a Doctor row, i.e. admins, pass as elsewhere).

const TZ = 'Asia/Kolkata';
const THUMB_WIDTH = 360;

/** GET /api/opd/my-queue/:appointmentId/scans — the visit's pages. */
export const listMyScans = async (req: Request, res: Response): Promise<void> => {
  try {
    const own = await loadOwnAppointment(req, res);
    if (!own) return;
    res.status(200).json({ data: listScans(own.appt.id) });
  } catch (error) {
    console.error('[opd:scans:list] failed:', error);
    res.status(500).json({ error: 'Failed to load the scanned pages' });
  }
};

/**
 * POST /api/opd/my-queue/:appointmentId/scans (multipart `pages`, 1–10 images)
 * — store photos of the written note sheet. Every page must really be an image
 * (checked from its bytes); one bad page rejects the whole upload.
 */
export const uploadMyScans = async (req: Request, res: Response): Promise<void> => {
  try {
    const own = await loadOwnAppointment(req, res);
    if (!own) return;
    const files = (Array.isArray(req.files) ? req.files : []) as Express.Multer.File[];
    if (!files.length) {
      res.status(400).json({ error: 'No pages uploaded' });
      return;
    }
    const types = files.map((f) => allowedType(f.buffer, IMAGE_TYPES));
    if (types.some((t) => !t)) {
      res.status(400).json({ error: 'Each page must be a photo (JPEG, PNG, WebP or HEIC)' });
      return;
    }
    const existing = listScans(own.appt.id).length;
    if (existing + files.length > MAX_PAGES_PER_VISIT) {
      res.status(400).json({ error: `A visit can have up to ${MAX_PAGES_PER_VISIT} pages. It has ${existing} already.` });
      return;
    }
    const now = Date.now();
    const saved = files.map((f, i) => saveScan(own.appt.id, f.buffer, types[i]!, i, now));
    await auditLog(req, {
      module: 'opd-scans',
      action: 'UPLOAD',
      entityType: 'Appointment',
      entityId: own.appt.id,
      payload: { pages: saved.map((p) => p.id), via: 'mobile' },
    });
    res.status(201).json({ data: listScans(own.appt.id) });
  } catch (error) {
    console.error('[opd:scans:upload] failed:', error);
    res.status(500).json({ error: 'Failed to save the scanned pages' });
  }
};

/**
 * GET /api/opd/my-queue/:appointmentId/scans/:pageId[?size=thumb] — one page.
 * `no-store` so neither the phone nor a proxy keeps a copy.
 */
/** Send one page (or its thumbnail) with no-store headers. False if it is not there. */
async function sendPage(req: Request, res: Response, appointmentId: number): Promise<boolean> {
  const f = scanFile(appointmentId, String(req.params.pageId ?? ''));
  if (!f) {
    res.status(404).json({ error: 'Page not found' });
    return false;
  }
  res.set('Cache-Control', 'no-store, private');
  res.set('X-Content-Type-Options', 'nosniff');
  if (req.query.size === 'thumb') {
    try {
      const thumb = await sharp(f.filePath).rotate().resize({ width: THUMB_WIDTH, withoutEnlargement: true }).jpeg({ quality: 70 }).toBuffer();
      res.type('image/jpeg').send(thumb);
      return true;
    } catch {
      // A format sharp can't read here (e.g. HEIC without libheif): send the page itself.
    }
  }
  res.type(f.contentType).send(fs.readFileSync(f.filePath));
  return true;
}

export const getMyScan = async (req: Request, res: Response): Promise<void> => {
  try {
    const own = await loadOwnAppointment(req, res);
    if (!own) return;
    await sendPage(req, res, own.appt.id);
  } catch (error) {
    console.error('[opd:scans:get] failed:', error);
    res.status(500).json({ error: 'Failed to load the page' });
  }
};

/**
 * DELETE /api/opd/my-queue/:appointmentId/scans/:pageId — remove a page.
 * Only on the visit's own day (hospital time), so the record can't be changed later.
 */
export const deleteMyScan = async (req: Request, res: Response): Promise<void> => {
  try {
    const own = await loadOwnAppointment(req, res);
    if (!own) return;
    if (own.appt.date !== moment().tz(TZ).format('YYYY-MM-DD')) {
      res.status(409).json({ error: 'Pages can only be removed on the day of the visit.' });
      return;
    }
    const pageId = String(req.params.pageId ?? '');
    if (!deleteScan(own.appt.id, pageId)) {
      res.status(404).json({ error: 'Page not found' });
      return;
    }
    await auditLog(req, {
      module: 'opd-scans',
      action: 'DELETE',
      entityType: 'Appointment',
      entityId: own.appt.id,
      payload: { page: pageId, via: 'mobile' },
    });
    res.status(200).json({ data: listScans(own.appt.id) });
  } catch (error) {
    console.error('[opd:scans:delete] failed:', error);
    res.status(500).json({ error: 'Failed to remove the page' });
  }
};

// ── Web panel: read-only view of the scanned pages on the OPD note ──────────
// Uploading and removing stay in the doctor's app. Any doctor (continuity of
// care, like the typed OPD note) and super admins may view; every view is audited.

const WEB_VIEWERS = ['doctor', 'super_admin'];

export function canViewVisitScans(role: unknown): boolean {
  return typeof role === 'string' && WEB_VIEWERS.includes(role);
}

/** Checks the viewer and the visit; replies and returns null when not allowed. */
async function loadVisitForView(req: Request, res: Response): Promise<number | null> {
  // The session token only carries { id, username }, so the role comes from the DB.
  const userId = req.user?.id;
  const viewer = typeof userId === 'number' && userId > 0
    ? await prisma.user.findUnique({ where: { id: userId }, select: { role: true } })
    : null;
  if (!canViewVisitScans(viewer?.role)) {
    res.status(403).json({ error: 'Only doctors can view the scanned OPD note' });
    return null;
  }
  const id = Number(req.params.appointmentId);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Invalid appointment id' });
    return null;
  }
  const appt = await prisma.appointment.findUnique({ where: { id }, select: { id: true } });
  if (!appt) {
    res.status(404).json({ error: 'Appointment not found' });
    return null;
  }
  return appt.id;
}

/** GET /api/opd/visit/:appointmentId/scans — the visit's pages (web, read-only). */
export const listVisitScans = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = await loadVisitForView(req, res);
    if (id === null) return;
    const pages = listScans(id);
    if (pages.length) await auditLog(req, { module: 'opd-scans', action: 'VIEW', entityType: 'Appointment', entityId: id, payload: { pages: pages.length, via: 'web' } });
    res.status(200).json({ data: pages });
  } catch (error) {
    console.error('[opd:scans:web-list] failed:', error);
    res.status(500).json({ error: 'Failed to load the scanned pages' });
  }
};

/** GET /api/opd/visit/:appointmentId/scans/:pageId[?size=thumb] — one page (web, read-only). */
export const getVisitScan = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = await loadVisitForView(req, res);
    if (id === null) return;
    await sendPage(req, res, id);
  } catch (error) {
    console.error('[opd:scans:web-get] failed:', error);
    res.status(500).json({ error: 'Failed to load the page' });
  }
};
