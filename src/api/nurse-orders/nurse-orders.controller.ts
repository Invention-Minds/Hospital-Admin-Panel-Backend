import type { Request, Response } from 'express';
import prisma from '../../service/prisma-client';
import { auditLog } from '../../service/app-audit';
import { createNewPrescription, discontinuePrescription } from '../ipd/ipd-prescription.controller';
import { ER_NURSE, getNurseAllowedWardIds, isNurse, isNursingSuperintendent } from '../_shared/nursing-roles';

// Medicines a doctor tells a nurse to give, entered by the nurse under the
// doctor's name (IPD or ER). The order takes effect at once — the IPD
// prescription (MAR + pharmacy) or ER treatment row is created with it — and
// the named doctor approves or rejects it afterwards in Approvals. Rejecting
// stops the IPD prescription and tells the nurse.

/** Pending longer than this shows as overdue. */
export const OVERDUE_HOURS = 24;
const MAX_BULK = 50;

type Actor = { id: number; username: string; role: string | null; subAdminType: string | null };

async function actorOf(req: Request): Promise<Actor | null> {
  const id = req.user?.id;
  if (typeof id !== 'number' || !Number.isFinite(id) || id <= 0) return null;
  const u = await prisma.user.findUnique({ where: { id }, select: { id: true, username: true, role: true, subAdminType: true } });
  return u ? { id: u.id, username: u.username, role: u.role, subAdminType: u.subAdminType } : null;
}

/** Ward, ER and nursing-superintendent nurses can enter orders. */
export const canEnter = (a: Pick<Actor, 'role' | 'subAdminType'>): boolean =>
  a.role === 'sub_admin' && (isNurse(a.subAdminType) || a.subAdminType === ER_NURSE || isNursingSuperintendent(a.subAdminType));

export const isOverdue = (status: string, enteredAt: Date, now = Date.now()): boolean =>
  status === 'pending' && now - enteredAt.getTime() > OVERDUE_HOURS * 3600_000;

const clean = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 500) : null);

/** Run an existing handler and collect what it would have sent. */
async function runHandler(
  handler: (req: Request, res: Response) => Promise<void>,
  req: Request,
  params: Record<string, string>,
  body: Record<string, unknown>,
): Promise<{ status: number; body: any }> {
  let status = 200;
  let sent: any = null;
  const inner = Object.assign(Object.create(req), { params, body }) as Request;
  const res = {
    status(c: number) { status = c; return res; },
    json(b: unknown) { sent = b; return res; },
    set() { return res; },
    setHeader() { return res; },
  } as unknown as Response;
  await handler(inner, res);
  return { status, body: sent };
}

async function doctorById(doctorId: unknown) {
  const id = Number(doctorId);
  if (!Number.isInteger(id) || id <= 0) return null;
  return prisma.doctor.findFirst({ where: { id, isActive: { not: false } }, select: { id: true, name: true, userId: true } });
}

function shape(o: any, now = Date.now()) {
  return { ...o, overdue: isOverdue(o.status, new Date(o.enteredAt), now) };
}

async function notifyUser(userId: number, title: string, message: string, entity: string, critical = false) {
  try {
    await prisma.notification.create({
      data: { type: 'nurse_med_order', title, message, status: 'unread', userId, isCritical: critical, entityId: 0, entityType: entity },
    });
  } catch (err) {
    console.warn('[nurse-orders:notify] failed:', (err as Error).message);
  }
}

/** GET /api/nurse-orders/doctors?q= — doctors a nurse can name. */
export const listDoctors = async (req: Request, res: Response): Promise<void> => {
  try {
    const q = clean(req.query.q);
    const rows = await prisma.doctor.findMany({
      where: { isActive: { not: false }, ...(q ? { name: { contains: q } } : {}) },
      select: { id: true, name: true, departmentName: true },
      orderBy: { name: 'asc' },
      take: 50,
    });
    res.json({ data: rows });
  } catch (err) {
    console.error('[nurse-orders:doctors] failed:', err);
    res.status(500).json({ error: 'Could not load doctors' });
  }
};

/** POST /api/nurse-orders/ipd/:admissionId — nurse enters an IPD medicine for a doctor. */
export const enterIpdOrder = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await actorOf(req);
    if (!actor) { res.status(401).json({ error: 'Authentication required' }); return; }
    if (!canEnter(actor)) { res.status(403).json({ error: 'Only nurses can enter a medicine for a doctor.' }); return; }

    const { admissionId } = req.params;
    const b = req.body ?? {};
    const doctor = await doctorById(b.doctorId);
    if (!doctor) { res.status(400).json({ error: 'Pick the doctor who asked for this medicine.' }); return; }
    const genericName = clean(b.genericName);
    const dose = clean(b.dose);
    const route = clean(b.route) ?? 'oral';
    const frequency = clean(b.frequency);
    const duration = clean(b.duration);
    if (!genericName || !dose || !frequency || !duration) {
      res.status(400).json({ error: 'Medicine, dose, frequency and duration are required.' });
      return;
    }

    const admission = await prisma.ipdAdmission.findUnique({ where: { id: admissionId }, select: { id: true, prn: true, wardId: true, discharge: { select: { id: true } } } });
    if (!admission) { res.status(404).json({ error: 'Admission not found' }); return; }
    if (admission.discharge) { res.status(409).json({ error: 'This patient has been discharged.' }); return; }
    const allowed = await getNurseAllowedWardIds(actor.id);
    if (allowed && (!admission.wardId || !allowed.includes(admission.wardId))) {
      res.status(403).json({ error: 'This patient is not on your ward.' });
      return;
    }

    // Same path as a doctor's prescription: pregnancy and stock checks, MAR,
    // pharmacy notification. Its 409 warnings go back to the nurse unchanged.
    const quantity = Number.isInteger(Number(b.quantity)) && Number(b.quantity) > 0 ? Number(b.quantity) : 1;
    const out = await runHandler(createNewPrescription, req, { admissionId }, {
      prescribedBy: doctor.name,
      genericName,
      brandName: clean(b.brandName),
      dose,
      frequency,
      duration,
      route,
      instructions: clean(b.instructions),
      quantity,
      prescriptionType: clean(b.prescriptionType),
      pregnancyAcknowledged: b.pregnancyAcknowledged === true,
      stockAcknowledged: b.stockAcknowledged === true,
    });
    if (out.status !== 201) { res.status(out.status).json(out.body); return; }
    const rx = out.body?.data;

    const person = await prisma.patientDetails.findFirst({ where: { prn: Number(admission.prn) || -1 }, select: { name: true } });
    const order = await prisma.nurseMedOrder.create({
      data: {
        setting: 'ipd',
        admissionId,
        ipdPrescriptionId: rx.id,
        patientLabel: [person?.name, `PRN ${admission.prn}`].filter(Boolean).join(' · '),
        doctorId: doctor.id,
        doctorName: doctor.name,
        enteredById: actor.id,
        enteredBy: actor.username,
        drug: rx.brandName ? `${genericName} (${rx.brandName})` : genericName,
        dose,
        route,
        frequency,
        duration,
        instructions: clean(b.instructions),
      },
    });
    await auditLog(req, { module: 'nurse-orders', action: 'CREATE', entityType: 'NurseMedOrder', entityId: order.id, payload: { setting: 'ipd', admissionId, doctorId: doctor.id, ipdPrescriptionId: rx.id } });
    if (doctor.userId) await notifyUser(doctor.userId, 'Medicine to approve', `${actor.username} entered ${order.drug} ${dose} for ${order.patientLabel} on your behalf.`, `NurseMedOrder:${order.id}`);
    res.status(201).json({ data: shape(order), stockProbe: out.body?.stockProbe });
  } catch (err) {
    console.error('[nurse-orders:ipd] failed:', err);
    res.status(500).json({ error: 'Could not save the medicine' });
  }
};

/** POST /api/nurse-orders/er/:emergencyId — nurse enters an ER medicine for a doctor. */
export const enterErOrder = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = await actorOf(req);
    if (!actor) { res.status(401).json({ error: 'Authentication required' }); return; }
    if (!canEnter(actor)) { res.status(403).json({ error: 'Only nurses can enter a medicine for a doctor.' }); return; }

    const emergencyId = Number(req.params.emergencyId);
    if (!Number.isInteger(emergencyId) || emergencyId <= 0) { res.status(400).json({ error: 'Invalid ER case' }); return; }
    const b = req.body ?? {};
    const doctor = await doctorById(b.doctorId);
    if (!doctor) { res.status(400).json({ error: 'Pick the doctor who asked for this medicine.' }); return; }
    const drug = clean(b.drug ?? b.genericName);
    const dose = clean(b.dose);
    const route = clean(b.route);
    if (!drug || !dose || !route) { res.status(400).json({ error: 'Medicine, dose and route are required.' }); return; }

    const er = await prisma.emergency.findUnique({ where: { id: emergencyId }, select: { id: true, patientName: true, patientPrn: true, prn: true } });
    if (!er) { res.status(404).json({ error: 'ER case not found' }); return; }

    const given = b.givenNow === true;
    const { order, treatment } = await prisma.$transaction(async (tx) => {
      // Not signed: the doctor's approval signs it.
      const treatment = await tx.emergencyTreatment.create({
        data: {
          emergencyId,
          drug,
          dose,
          route,
          frequency: clean(b.frequency),
          givenAt: given ? new Date() : null,
          givenBy: given ? actor.username : null,
          signedBy: null,
          signedAt: null,
          createdBy: actor.username,
        },
      });
      const order = await tx.nurseMedOrder.create({
        data: {
          setting: 'er',
          emergencyId,
          emergencyTreatmentId: treatment.id,
          patientLabel: [er.patientName, er.patientPrn ? `PRN ${er.patientPrn}` : `ER ${er.prn}`].filter(Boolean).join(' · '),
          doctorId: doctor.id,
          doctorName: doctor.name,
          enteredById: actor.id,
          enteredBy: actor.username,
          drug,
          dose,
          route,
          frequency: clean(b.frequency),
          duration: clean(b.duration),
          instructions: clean(b.instructions),
        },
      });
      return { order, treatment };
    });
    await auditLog(req, { module: 'nurse-orders', action: 'CREATE', entityType: 'NurseMedOrder', entityId: order.id, payload: { setting: 'er', emergencyId, doctorId: doctor.id, emergencyTreatmentId: treatment.id, givenNow: given } });
    if (doctor.userId) await notifyUser(doctor.userId, 'Medicine to approve', `${actor.username} entered ${drug} ${dose} for ${order.patientLabel} (ER) on your behalf.`, `NurseMedOrder:${order.id}`);
    res.status(201).json({ data: shape(order) });
  } catch (err) {
    console.error('[nurse-orders:er] failed:', err);
    res.status(500).json({ error: 'Could not save the medicine' });
  }
};

async function callerDoctor(req: Request) {
  const id = req.user?.id;
  if (typeof id !== 'number') return null;
  return prisma.doctor.findFirst({ where: { userId: id }, select: { id: true, name: true } });
}

/** GET /api/nurse-orders/approvals?status=pending|decided — the doctor's list. */
export const myApprovals = async (req: Request, res: Response): Promise<void> => {
  try {
    const doctor = await callerDoctor(req);
    if (!doctor) { res.status(403).json({ error: 'Only doctors approve medicines.' }); return; }
    const decided = req.query.status === 'decided';
    const rows = await prisma.nurseMedOrder.findMany({
      where: decided
        ? { doctorId: doctor.id, status: { in: ['approved', 'rejected'] }, decidedAt: { gte: new Date(Date.now() - 7 * 86400_000) } }
        : { doctorId: doctor.id, status: 'pending' },
      orderBy: decided ? { decidedAt: 'desc' } : { enteredAt: 'asc' },
      take: 200,
    });
    const now = Date.now();
    res.set('Cache-Control', 'private, no-store').json({ data: rows.map((r) => shape(r, now)) });
  } catch (err) {
    console.error('[nurse-orders:approvals] failed:', err);
    res.status(500).json({ error: 'Could not load approvals' });
  }
};

/** GET /api/nurse-orders/approvals/count — badge. */
export const myApprovalCount = async (req: Request, res: Response): Promise<void> => {
  try {
    const doctor = await callerDoctor(req);
    if (!doctor) { res.json({ data: { pending: 0, overdue: 0 } }); return; }
    const [pending, overdue] = await Promise.all([
      prisma.nurseMedOrder.count({ where: { doctorId: doctor.id, status: 'pending' } }),
      prisma.nurseMedOrder.count({ where: { doctorId: doctor.id, status: 'pending', enteredAt: { lt: new Date(Date.now() - OVERDUE_HOURS * 3600_000) } } }),
    ]);
    res.set('Cache-Control', 'private, no-store').json({ data: { pending, overdue } });
  } catch (err) {
    console.error('[nurse-orders:count] failed:', err);
    res.status(500).json({ error: 'Could not load approvals' });
  }
};

/** GET /api/nurse-orders/entered — the nurse's own entries from the last 7 days. */
export const myEntries = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.user?.id;
    if (typeof id !== 'number') { res.status(401).json({ error: 'Authentication required' }); return; }
    const rows = await prisma.nurseMedOrder.findMany({
      where: { enteredById: id, enteredAt: { gte: new Date(Date.now() - 7 * 86400_000) } },
      orderBy: { enteredAt: 'desc' },
      take: 200,
    });
    const now = Date.now();
    res.set('Cache-Control', 'private, no-store').json({ data: rows.map((r) => shape(r, now)) });
  } catch (err) {
    console.error('[nurse-orders:entered] failed:', err);
    res.status(500).json({ error: 'Could not load your entries' });
  }
};

/** GET /api/nurse-orders/patient?admissionId=…|emergencyId=… — orders on one patient. */
export const patientOrders = async (req: Request, res: Response): Promise<void> => {
  try {
    const admissionId = clean(req.query.admissionId);
    const emergencyId = Number(req.query.emergencyId);
    if (!admissionId && !(Number.isInteger(emergencyId) && emergencyId > 0)) { res.status(400).json({ error: 'admissionId or emergencyId is required' }); return; }
    const rows = await prisma.nurseMedOrder.findMany({
      where: admissionId ? { admissionId } : { emergencyId },
      orderBy: { enteredAt: 'desc' },
      take: 100,
    });
    const now = Date.now();
    res.set('Cache-Control', 'private, no-store').json({ data: rows.map((r) => shape(r, now)) });
  } catch (err) {
    console.error('[nurse-orders:patient] failed:', err);
    res.status(500).json({ error: 'Could not load the orders' });
  }
};

type Decision = { id: string; ok: boolean; error?: string; status?: number };

/** Approve one order as `doctor`. Only the named doctor, only while pending. */
async function approveOne(req: Request, doctor: { id: number; name: string }, id: string): Promise<Decision> {
  const order = await prisma.nurseMedOrder.findUnique({ where: { id } });
  if (!order) return { id, ok: false, status: 404, error: 'Not found' };
  if (order.doctorId !== doctor.id) return { id, ok: false, status: 403, error: 'This was entered for another doctor.' };
  if (order.enteredById === req.user!.id) return { id, ok: false, status: 403, error: 'You cannot approve your own entry.' };
  if (order.status !== 'pending') return { id, ok: false, status: 409, error: `Already ${order.status}.` };
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const done = await tx.nurseMedOrder.updateMany({
      where: { id, status: 'pending' },
      data: { status: 'approved', decidedAt: now, decidedById: req.user!.id, decidedBy: doctor.name },
    });
    if (done.count !== 1) throw new Error('raced');
    if (order.emergencyTreatmentId) {
      await tx.emergencyTreatment.update({ where: { id: order.emergencyTreatmentId }, data: { signedBy: doctor.name, signedAt: now } });
    }
  });
  await auditLog(req, { module: 'nurse-orders', action: 'SIGN', entityType: 'NurseMedOrder', entityId: id, payload: { setting: order.setting } });
  return { id, ok: true };
}

/** POST /api/nurse-orders/:id/approve */
export const approveOrder = async (req: Request, res: Response): Promise<void> => {
  try {
    const doctor = await callerDoctor(req);
    if (!doctor) { res.status(403).json({ error: 'Only doctors approve medicines.' }); return; }
    const r = await approveOne(req, doctor, req.params.id);
    if (!r.ok) { res.status(r.status ?? 400).json({ error: r.error }); return; }
    res.json({ data: r });
  } catch (err) {
    console.error('[nurse-orders:approve] failed:', err);
    res.status(500).json({ error: 'Could not approve' });
  }
};

/** POST /api/nurse-orders/approve-many { ids } — tick several and approve. */
export const approveMany = async (req: Request, res: Response): Promise<void> => {
  try {
    const doctor = await callerDoctor(req);
    if (!doctor) { res.status(403).json({ error: 'Only doctors approve medicines.' }); return; }
    const ids = Array.isArray(req.body?.ids) ? [...new Set((req.body.ids as unknown[]).filter((x): x is string => typeof x === 'string'))] : [];
    if (!ids.length || ids.length > MAX_BULK) { res.status(400).json({ error: `Send 1 to ${MAX_BULK} ids.` }); return; }
    const results: Decision[] = [];
    for (const id of ids) {
      try { results.push(await approveOne(req, doctor, id)); } catch { results.push({ id, ok: false, error: 'Could not approve' }); }
    }
    res.json({ data: { approved: results.filter((r) => r.ok).length, results } });
  } catch (err) {
    console.error('[nurse-orders:approve-many] failed:', err);
    res.status(500).json({ error: 'Could not approve' });
  }
};

/** POST /api/nurse-orders/:id/reject { reason } — stops the IPD prescription and tells the nurse. */
export const rejectOrder = async (req: Request, res: Response): Promise<void> => {
  try {
    const doctor = await callerDoctor(req);
    if (!doctor) { res.status(403).json({ error: 'Only doctors approve medicines.' }); return; }
    const reason = clean(req.body?.reason);
    if (!reason) { res.status(400).json({ error: 'Say why you are rejecting it.' }); return; }
    const order = await prisma.nurseMedOrder.findUnique({ where: { id: req.params.id } });
    if (!order) { res.status(404).json({ error: 'Not found' }); return; }
    if (order.doctorId !== doctor.id) { res.status(403).json({ error: 'This was entered for another doctor.' }); return; }
    if (order.status !== 'pending') { res.status(409).json({ error: `Already ${order.status}.` }); return; }

    const done = await prisma.nurseMedOrder.updateMany({
      where: { id: order.id, status: 'pending' },
      data: { status: 'rejected', decidedAt: new Date(), decidedById: req.user!.id, decidedBy: doctor.name, rejectReason: reason },
    });
    if (done.count !== 1) { res.status(409).json({ error: 'Someone else decided this a moment ago.' }); return; }

    // Stop the medicine on the MAR — the usual discontinue path (HMIS push included).
    if (order.ipdPrescriptionId) {
      const out = await runHandler(discontinuePrescription, req, { prescriptionId: order.ipdPrescriptionId }, { reason: `Rejected by ${doctor.name}: ${reason}` });
      if (out.status >= 300) console.warn('[nurse-orders:reject] discontinue failed:', out.status, out.body);
    }
    await auditLog(req, { module: 'nurse-orders', action: 'STATUS_CHANGE', entityType: 'NurseMedOrder', entityId: order.id, payload: { to: 'rejected', reason, setting: order.setting } });
    await notifyUser(
      order.enteredById,
      'Medicine rejected',
      `${doctor.name} rejected ${order.drug} ${order.dose} for ${order.patientLabel ?? 'the patient'}: ${reason}${order.setting === 'ipd' ? ' It has been stopped on the MAR.' : ''}`,
      `NurseMedOrder:${order.id}`,
      true,
    );
    res.json({ data: { id: order.id, ok: true } });
  } catch (err) {
    console.error('[nurse-orders:reject] failed:', err);
    res.status(500).json({ error: 'Could not reject' });
  }
};
