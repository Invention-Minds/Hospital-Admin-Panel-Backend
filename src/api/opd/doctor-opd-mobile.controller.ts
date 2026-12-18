import type { Request, Response } from 'express';
import moment from 'moment-timezone';
import prisma from '../../service/prisma-client';
import { getClinicalActor } from '../../middleware/audit-guard';
import { auditLog } from '../../service/app-audit';
import { notifyConsultationStarted } from '../appointments/appointment.controller';
import { clearPriorityFor, getPriorityFor } from '../priority/priority.controller';
import { snapshotTemplateFields } from '../note-template/note-template.controller';
import { renderVisitSummaryForAppointment, VisitSummaryError } from '../../service/record-builder.service';
import { savePrivateFile } from '../../service/record-access.service';
import { uploadMediaToGoBuzz, sendDocumentTemplate, formatGoBuzzPhone } from '../../service/gobuzz-document';
import { generatePrescriptionId, isPrescriber } from '../prescription/prescription.controller';
import { syncPrescriptionToHmis } from '../prescription/prescription-sync';
import { formatGoBuzzNumber, sendGoBuzzMessage } from '../whatsapp/whatsapp.controller';
import { mapOpdFormToColumns } from './opd.controller';
import { appBodyToForm, followUpOnNoteSave, followUpOnStart, legacyNoteSections, shapeAssessment, templateChoice, type AppNoteBody } from './opd-mobile-note';

// Doctor mobile app — the logged-in doctor's OPD day. Separate from the web
// endpoints (which stay unchanged): the queue is scoped server-side to the
// doctor, "today" is the hospital's date (IST, not UTC), visit progress is one
// state instead of four booleans, and start/finish/save write only the fields
// they own. Users without a Doctor row (admins) see every doctor's queue.

const TZ = 'Asia/Kolkata';
// OPDAssessment has no diagnosis column; it is stored as the first line of
// treatmentPlan. The helpers live in opd-diagnosis.ts (shared with the web form + PDF).
import { joinPlan, splitPlan } from './opd-diagnosis';
import { listScans } from './opd-scans';
export { DX_PREFIX, joinPlan, splitPlan } from './opd-diagnosis';

export type OpdVisitState = 'waiting' | 'in_consultation' | 'done' | 'postponed';

export function visitState(a: { checkedOut: boolean | null; endConsultation: boolean | null; postPond: boolean | null }): OpdVisitState {
  if (a.checkedOut && a.endConsultation) return 'done';
  if (a.checkedOut) return 'in_consultation';
  if (a.postPond) return 'postponed';
  return 'waiting';
}

/** "10:30 AM" → minutes since midnight, for ordering; unparsable times sort last. */
function slotMinutes(time: string | null | undefined): number {
  const m = moment(time ?? '', ['h:mm A', 'hh:mm A', 'HH:mm'], true);
  return m.isValid() ? m.hours() * 60 + m.minutes() : 24 * 60;
}

async function currentDoctor(req: Request) {
  const userId = typeof req.user?.id === 'number' ? req.user.id : undefined;
  return userId
    ? prisma.doctor.findFirst({
        where: { userId },
        select: { id: true, name: true, kmcNumber: true, departmentName: true, departmentId: true, slotDuration: true },
      })
    : null;
}

const APPOINTMENT_SELECT = {
  id: true,
  phoneNumber: true,
  doctorId: true,
  doctorName: true,
  department: true,
  patientName: true,
  prnNumber: true,
  age: true,
  gender: true,
  date: true,
  time: true,
  type: true,
  patientType: true,
  isfollowup: true,
  prefix: true,
  checkedInTime: true,
  checkedOut: true,
  checkedOutTime: true,
  endConsultation: true,
  endConsultationTime: true,
  postPond: true,
  BPs: true,
  BPd: true,
  pulse: true,
  RR: true,
  temp: true,
  spo2: true,
  height: true,
  weight: true,
} as const;

/** Loads the appointment and checks it belongs to the logged-in doctor (admins pass). Sends the error itself. */
export async function loadOwnAppointment(req: Request, res: Response) {
  const appointmentId = Number(req.params.appointmentId);
  if (!Number.isInteger(appointmentId) || appointmentId <= 0) {
    res.status(400).json({ error: 'Invalid appointment id' });
    return null;
  }
  const [doctor, appt] = await Promise.all([
    currentDoctor(req),
    prisma.appointment.findUnique({ where: { id: appointmentId }, select: APPOINTMENT_SELECT }),
  ]);
  if (!appt) {
    res.status(404).json({ error: 'Appointment not found' });
    return null;
  }
  if (doctor && appt.doctorId !== doctor.id) {
    res.status(403).json({ error: 'This patient is not in your OPD' });
    return null;
  }
  return { doctor, appt };
}

function vitalsOf(a: { BPs: string | null; BPd: string | null; pulse: string | null; RR: string | null; temp: string | null; spo2: string | null; height: string | null; weight: string | null }) {
  return {
    bp: a.BPs && a.BPd ? `${a.BPs}/${a.BPd}` : null,
    pulse: a.pulse || null,
    rr: a.RR || null,
    temp: a.temp || null,
    spo2: a.spo2 || null,
    height: a.height || null,
    weight: a.weight || null,
  };
}

/** GET /api/opd/my-queue — today's checked-in patients for the logged-in doctor. */
export const getMyOpdQueue = async (req: Request, res: Response): Promise<void> => {
  try {
    const doctor = await currentDoctor(req);
    const today = moment().tz(TZ).format('YYYY-MM-DD');

    const appts = await prisma.appointment.findMany({
      where: {
        date: today,
        checkedIn: true,
        status: 'confirmed',
        ...(doctor ? { doctorId: doctor.id } : {}),
      },
      select: APPOINTMENT_SELECT,
      take: 300,
    });

    const ids = appts.map((a) => a.id);
    const prns = [...new Set(appts.map((a) => a.prnNumber).filter((p): p is number => p != null).map(String))];
    const startOfToday = moment.tz(today, TZ).toDate();

    const [assessments, notes, results, allergies] = await Promise.all([
      // The visit's OPD note: the web's OPDAssessment (per appointment)…
      ids.length
        ? prisma.oPDAssessment.findMany({ where: { appointmentId: { in: ids } }, select: { id: true, appointmentId: true }, orderBy: { id: 'desc' } })
        : [],
      // …or a DoctorNote saved by an earlier app version (one per PRN per date).
      prns.length
        ? prisma.doctorNote.findMany({ where: { prn: { in: prns.map(Number) }, date: today }, select: { id: true, prn: true }, orderBy: { id: 'desc' } })
        : [],
      prns.length
        ? prisma.investigationResult.findMany({
            where: { prn: { in: prns }, isDeleted: false, createdAt: { gte: startOfToday } },
            select: { prn: true, criticalFlag: true },
          })
        : [],
      prns.length ? prisma.allergy.findMany({ where: { prn: { in: prns } }, select: { prn: true, genericName: true } }) : [],
    ]);

    const noteByPrn = new Map<number, number>();
    for (const n of notes) if (!noteByPrn.has(n.prn)) noteByPrn.set(n.prn, n.id);
    const assessmentByAppt = new Map<number, number>();
    for (const a of assessments) if (a.appointmentId != null && !assessmentByAppt.has(a.appointmentId)) assessmentByAppt.set(a.appointmentId, a.id);

    const data = appts
      .map((a) => {
        const prn = a.prnNumber != null ? String(a.prnNumber) : null;
        const res = prn ? results.filter((r) => r.prn === prn) : [];
        const pr = getPriorityFor(a.id);
        return {
          id: a.id,
          patientName: a.patientName,
          prn,
          age: a.age,
          gender: a.gender,
          time: a.time,
          visitType: a.isfollowup ? 'Follow-up' : a.patientType || a.type || null,
          state: visitState(a),
          checkedInAt: a.checkedInTime,
          startedAt: a.checkedOutTime,
          finishedAt: a.endConsultationTime,
          priority: pr && pr.priority !== 'normal' ? { level: pr.priority, reason: pr.reason ?? null } : null,
          assessmentId: assessmentByAppt.get(a.id) ?? (a.prnNumber != null ? noteByPrn.get(a.prnNumber) ?? null : null),
          resultsToday: res.length,
          criticalToday: res.some((r) => r.criticalFlag),
          allergies: prn ? allergies.filter((x) => x.prn === prn).map((x) => x.genericName) : [],
          vitals: vitalsOf(a),
          doctorName: doctor ? undefined : a.doctorName,
        };
      })
      .sort((x, y) => {
        // In consultation first, then priority patients, then by slot time.
        const rank = (r: typeof x) => (r.state === 'in_consultation' ? 0 : r.priority ? 1 : 2);
        return rank(x) - rank(y) || slotMinutes(x.time) - slotMinutes(y.time);
      });

    res.status(200).json({
      data,
      date: today,
      doctor: doctor ? { id: doctor.id, name: doctor.name, kmcNumber: doctor.kmcNumber, department: doctor.departmentName, departmentId: doctor.departmentId } : null,
    });
  } catch (error) {
    console.error('[opd:my-queue] failed:', error);
    res.status(500).json({ error: 'Failed to load your OPD queue' });
  }
};

type FollowUpTarget = { id: number; prnNumber: number | null; patientName: string; phoneNumber: string | null; prefix: string | null; doctorName: string | null };

/**
 * Mark the visit as a follow-up and, when `send`, WhatsApp the "free follow-up
 * within 7 working days" message (followup_appt_remainder, as the web sends).
 * Recipient = registered patient number, else the booking number. A failed
 * send is logged, never thrown: it must not block starting or saving.
 */
async function markFollowUp(req: Request, appt: FollowUpTarget, doctorName: string | null, send: boolean): Promise<{ sent: boolean }> {
  await prisma.appointment.update({ where: { id: appt.id }, data: { isfollowup: true, isFollowupTime: new Date() } });
  if (!send) return { sent: false };
  try {
    const pd = appt.prnNumber != null ? await prisma.patientDetails.findUnique({ where: { prn: appt.prnNumber }, select: { mobileNo: true } }) : null;
    const phone = [pd?.mobileNo, appt.phoneNumber].map((p) => (p ?? '').trim()).find(Boolean);
    if (!phone) {
      console.warn(`[opd:mobile-followup] appointment ${appt.id}: no phone number, message not sent`);
      return { sent: false };
    }
    const response = await sendGoBuzzMessage({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: formatGoBuzzNumber(phone),
      type: 'template',
      template: {
        name: 'followup_appt_remainder',
        language: { code: 'en' },
        components: [{
          type: 'body',
          parameters: [
            { type: 'text', text: `${appt.prefix ?? ''} ${appt.patientName}`.trim() },
            { type: 'text', text: doctorName ?? appt.doctorName ?? 'your doctor' },
          ],
        }],
      },
    });
    const messageId = response.data?.messages?.[0]?.id;
    if (!messageId) {
      console.error(`[opd:mobile-followup] appointment ${appt.id}: unexpected GoBuzz response`, JSON.stringify(response.data));
      return { sent: false };
    }
    await auditLog(req, {
      module: 'opd', action: 'WHATSAPP_SENT', entityType: 'Appointment', entityId: appt.id,
      payload: { kind: 'free-followup', sentTo: `******${phone.replace(/\D/g, '').slice(-4)}`, messageId, via: 'mobile' },
    });
    return { sent: true };
  } catch (e) {
    console.error(`[opd:mobile-followup] appointment ${appt.id}: send failed`, (e as { response?: { data?: unknown } })?.response?.data ?? e);
    return { sent: false };
  }
}

/** POST /api/opd/my-queue/:appointmentId/start — closes any other open consultation of this doctor, then starts this one. */
export const startMyConsultation = async (req: Request, res: Response): Promise<void> => {
  try {
    const actorId = getClinicalActor(req, res);
    if (actorId === null) return;
    const own = await loadOwnAppointment(req, res);
    if (!own) return;
    const { appt, doctor } = own;

    if (appt.checkedOut) {
      res.status(200).json({ data: { id: appt.id, state: visitState(appt) } });
      return;
    }

    const now = new Date();
    if (appt.doctorId != null) {
      await prisma.appointment.updateMany({
        where: { doctorId: appt.doctorId, date: appt.date, checkedOut: true, NOT: { endConsultation: true }, id: { not: appt.id } },
        data: { endConsultation: true, endConsultationTime: now },
      });
    }
    const waited = appt.checkedInTime ? Math.max(0, Math.round((now.getTime() - appt.checkedInTime.getTime()) / 60000)) : null;
    await prisma.appointment.update({
      where: { id: appt.id },
      data: { checkedOut: true, checkedOutTime: now, ...(waited != null ? { waitingTime: String(waited) } : {}) },
    });

    // Same as the web's Start: a new patient's visit is marked for follow-up and
    // gets the free follow-up message.
    const fu = followUpOnStart(appt);
    if (fu.mark) await markFollowUp(req, appt, doctor?.name ?? null, fu.send);

    clearPriorityFor(appt.id);
    if (appt.doctorId != null) {
      notifyConsultationStarted({
        doctorId: appt.doctorId,
        appointmentId: appt.id,
        patientName: appt.patientName,
        doctorName: doctor?.name ?? appt.doctorName,
      });
    }
    await auditLog(req, { module: 'opd', action: 'UPDATE', entityType: 'Appointment', entityId: appt.id, payload: { consultation: 'started', via: 'mobile' } });

    res.status(200).json({ data: { id: appt.id, state: 'in_consultation' as OpdVisitState, startedAt: now } });
  } catch (error) {
    console.error('[opd:my-queue:start] failed:', error);
    res.status(500).json({ error: 'Failed to start the consultation' });
  }
};

/** POST /api/opd/my-queue/:appointmentId/finish */
export const finishMyConsultation = async (req: Request, res: Response): Promise<void> => {
  try {
    const actorId = getClinicalActor(req, res);
    if (actorId === null) return;
    const own = await loadOwnAppointment(req, res);
    if (!own) return;
    const { appt } = own;

    const now = new Date();
    await prisma.appointment.update({
      where: { id: appt.id },
      data: {
        checkedOut: true,
        ...(appt.checkedOutTime ? {} : { checkedOutTime: now }),
        endConsultation: true,
        endConsultationTime: now,
      },
    });
    await auditLog(req, { module: 'opd', action: 'UPDATE', entityType: 'Appointment', entityId: appt.id, payload: { consultation: 'finished', via: 'mobile' } });

    res.status(200).json({ data: { id: appt.id, state: 'done' as OpdVisitState, finishedAt: now } });
  } catch (error) {
    console.error('[opd:my-queue:finish] failed:', error);
    res.status(500).json({ error: 'Failed to finish the consultation' });
  }
};

/** A DoctorNote saved by an earlier app version (one per PRN per visit date) — read-only now. */
async function findVisitNote(prn: number, date: string) {
  return prisma.doctorNote.findFirst({ where: { prn, date }, orderBy: { id: 'desc' } });
}

/** The visit's OPD note = the web's OPDAssessment for this appointment (latest wins, as on the web). */
async function findVisitAssessment(appointmentId: number) {
  return prisma.oPDAssessment.findFirst({ where: { appointmentId }, orderBy: { id: 'desc' } });
}

const RX_SELECT = {
  id: true,
  prescriptionId: true,
  prescribedDate: true,
  prescribedBy: true,
  prescribedById: true,
  tablets: {
    select: { genericName: true, brandName: true, frequency: true, duration: true, instructions: true, quantity: true, quantityUnit: true },
    orderBy: { id: 'asc' as const },
  },
} as const;

const todayIst = () => moment().tz(TZ).format('YYYY-MM-DD');

/** GET /api/opd/my-queue/:appointmentId — patient header, vitals, allergies, OPD note, prescriptions. */
export const getMyConsultation = async (req: Request, res: Response): Promise<void> => {
  try {
    const own = await loadOwnAppointment(req, res);
    if (!own) return;
    const { appt, doctor } = own;
    const prn = appt.prnNumber != null ? String(appt.prnNumber) : null;

    const [assessment, legacy, allergies, visitRx, lastRx] = await Promise.all([
      findVisitAssessment(appt.id),
      appt.prnNumber != null ? findVisitNote(appt.prnNumber, appt.date) : null,
      prn ? prisma.allergy.findMany({ where: { prn }, select: { id: true, genericName: true } }) : [],
      // This visit's prescription (same PRN, same date) — the one "Update" edits.
      prn ? prisma.prescription.findFirst({ where: { prn, prescribedDate: appt.date }, orderBy: { id: 'desc' }, select: RX_SELECT }) : null,
      // The last one before this visit — for "Repeat last prescription".
      prn ? prisma.prescription.findFirst({ where: { prn, NOT: { prescribedDate: appt.date } }, orderBy: { id: 'desc' }, select: RX_SELECT }) : null,
    ]);

    // Same rule as the web's PUT /prescription: the prescribing doctor, on the day it was written.
    const canEditRx = !!visitRx && visitRx.prescribedDate === todayIst() && (await isPrescriber(req.user as any, visitRx));
    const rxOut = (rx: typeof visitRx) =>
      rx ? { prescriptionId: rx.prescriptionId, prescribedDate: rx.prescribedDate, prescribedBy: rx.prescribedBy, tablets: rx.tablets } : null;

    res.status(200).json({
      data: {
        id: appt.id,
        patientName: appt.patientName,
        prn,
        age: appt.age,
        gender: appt.gender,
        time: appt.time,
        date: appt.date,
        state: visitState(appt),
        // Templates are looked up by the doctor's department (as on the web), else the visit's.
        department: doctor?.departmentName ?? appt.department,
        // For a counselling estimate (the estimate goes to this number on WhatsApp).
        phone: appt.phoneNumber,
        vitals: vitalsOf(appt),
        allergies,
        doctorName: doctor?.name ?? appt.doctorName ?? null,
        note: assessment ? shapeAssessment(assessment) : null,
        // Only when there is no OPDAssessment: a note from an earlier app version, shown read-only.
        legacyNote: !assessment && legacy ? { id: legacy.id, sections: legacyNoteSections(legacy as unknown as Record<string, unknown>), updatedAt: legacy.updatedAt } : null,
        isFollowUp: !!appt.isfollowup,
        visitPrescription: visitRx ? { ...rxOut(visitRx), canEdit: canEditRx } : null,
        lastPrescription: rxOut(lastRx),
        // Photos of the handwritten note sheet (private; fetched via /scans/:pageId).
        scans: listScans(appt.id),
        canRemoveScans: appt.date === todayIst(),
      },
    });
  } catch (error) {
    console.error('[opd:my-queue:get] failed:', error);
    res.status(500).json({ error: 'Failed to load the consultation' });
  }
};

/**
 * PUT /api/opd/my-queue/:appointmentId/assessment — save the doctor's OPD note
 * into OPDAssessment, the record the web's OPD note form reads and writes.
 * Body: { fields: {history, examination, diagnosis, investigation, treatmentPlan},
 *         vitals, extras, followUp, vaccinations, noteTemplateId?, templatedValueMap? }.
 * Same column mapping as the web (mapOpdFormToColumns). Choosing a follow-up
 * marks the visit as a follow-up, as the web does (followUpOnNoteSave): the
 * free follow-up WhatsApp goes only to a New patient whose visit wasn't
 * already marked at Start. Nothing else is sent.
 */
export const saveMyAssessment = async (req: Request, res: Response): Promise<void> => {
  try {
    const actorId = getClinicalActor(req, res);
    if (actorId === null) return;
    const own = await loadOwnAppointment(req, res);
    if (!own) return;
    const { appt, doctor } = own;
    if (appt.prnNumber == null) {
      res.status(400).json({ error: 'This visit has no PRN, so a note cannot be saved. Ask reception to link the patient.' });
      return;
    }

    const body = (req.body ?? {}) as AppNoteBody;
    const existing = await findVisitAssessment(appt.id);
    const drawn = existing ? shapeAssessment(existing).drawn : [];
    const form = appBodyToForm(body, {
      creating: !existing,
      appt: { patientName: appt.patientName, age: appt.age, gender: appt.gender, prnNumber: appt.prnNumber, date: appt.date, department: appt.department },
      doctor: { name: doctor?.name ?? appt.doctorName ?? null, kmcNo: doctor?.kmcNumber ?? null, department: doctor?.departmentName ?? null },
      nowTime: moment().tz(TZ).format('HH:mm'),
      drawn,
    });
    const data: Record<string, unknown> = mapOpdFormToColumns(form, existing?.treatmentPlan);

    const tpl = templateChoice(body);
    if (tpl) {
      const schema = await snapshotTemplateFields(tpl.noteTemplateId);
      if (!schema) {
        res.status(400).json({ error: 'That note template no longer exists.' });
        return;
      }
      data.noteTemplateId = tpl.noteTemplateId;
      data.templatedValues = JSON.stringify({ _schema: schema, _values: tpl.values });
    } else if (body.noteTemplateId === null) {
      // The doctor switched back to the standard sections.
      data.noteTemplateId = null;
      data.templatedValues = null;
    }

    const saved = existing
      ? await prisma.oPDAssessment.update({ where: { id: existing.id }, data })
      : await prisma.oPDAssessment.create({
          data: { ...data, appointmentId: appt.id, doctorId: doctor?.id ?? appt.doctorId ?? null, createdBy: actorId } as any,
        });

    // A follow-up on the note marks the visit, as the web does; a new patient
    // not marked at Start also gets the free follow-up message then.
    let isFollowUp = !!appt.isfollowup;
    const fu = followUpOnNoteSave(appt, saved.followUp);
    if (fu.mark) {
      await markFollowUp(req, appt, doctor?.name ?? null, fu.send);
      isFollowUp = true;
    }

    await auditLog(req, {
      module: 'opd-assessment',
      action: existing ? 'UPDATE' : 'CREATE',
      entityType: 'OPDAssessment',
      entityId: saved.id,
      payload: { appointmentId: appt.id, templated: !!saved.noteTemplateId, followUp: saved.followUp ?? null, via: 'mobile' },
    });
    res.status(200).json({ data: shapeAssessment(saved), isFollowUp });
  } catch (error) {
    console.error('[opd:my-queue:assessment] failed:', error);
    res.status(500).json({ error: 'Failed to save the OPD note' });
  }
};

/** Same AppAuditLog key the web's "Send visit summary" writes, so web and app share the send history. */
const VISIT_SUMMARY_SEND_AUDIT = { module: 'opd-visit-summary', action: 'WHATSAPP_SENT', entityType: 'Appointment' } as const;

class SendError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/**
 * Send a PDF to the visit's patient on WhatsApp the way the web's working
 * "Send visit summary" does: an approved document template with the PDF
 * attached, body params [patient name, doctor name]. Recipient = the registered
 * patient number (else the booking number), never a number from the client.
 * Throws SendError with a doctor-readable reason; nothing fails silently.
 */
async function sendVisitPdf(opts: {
  appt: { prnNumber: number | null; patientName: string; phoneNumber: string | null };
  doctorName: string;
  filePath: string;
  displayName: string;
  templateName: string;
  templateLang: string;
}): Promise<{ sentTo: string; messageId: string }> {
  const nonBlank = (v: string | null | undefined) => (v && v.trim() ? v.trim() : undefined);
  const pd =
    opts.appt.prnNumber != null
      ? await prisma.patientDetails.findUnique({ where: { prn: opts.appt.prnNumber }, select: { name: true, mobileNo: true } })
      : null;
  const phone = nonBlank(pd?.mobileNo) ?? nonBlank(opts.appt.phoneNumber);
  if (!phone) throw new SendError(400, 'No phone number on record for this patient.');
  const patientName = nonBlank(pd?.name) ?? nonBlank(opts.appt.patientName) ?? 'Patient';
  const bodyParamNames = (process.env.GOBUZZ_OPD_SUMMARY_PARAM_NAMES || '').split(',').map((n) => n.trim()).filter(Boolean);
  try {
    const mediaId = await uploadMediaToGoBuzz(opts.filePath);
    const response = await sendDocumentTemplate({
      to: formatGoBuzzPhone(phone),
      templateName: opts.templateName,
      templateLang: opts.templateLang,
      mediaId,
      filename: opts.displayName,
      bodyParams: [patientName, opts.doctorName],
      ...(bodyParamNames.length ? { bodyParamNames } : {}),
    });
    const messageId = response.data?.messages?.[0]?.id;
    if (!messageId) {
      console.error('[opd:mobile-send] unexpected GoBuzz response:', response.data);
      throw new SendError(502, 'WhatsApp did not accept the message. Try again.');
    }
    return { sentTo: `******${phone.replace(/\D/g, '').slice(-4)}`, messageId };
  } catch (e) {
    if (e instanceof SendError) throw e;
    const gobuzz = (e as { response?: { data?: any } })?.response?.data;
    const reason = gobuzz
      ? gobuzz?.error?.error_data?.details || gobuzz?.error?.message || gobuzz?.message || JSON.stringify(gobuzz)
      : (e as Error).message;
    console.error('[opd:mobile-send] GoBuzz rejection:', gobuzz ? JSON.stringify(gobuzz) : e);
    throw new SendError(502, `WhatsApp send rejected: ${String(reason).slice(0, 200)}`);
  }
}

/**
 * POST /api/opd/my-queue/:appointmentId/send-notes — WhatsApp the consultation
 * summary PDF (notes, vitals, tests, medicines) to the patient, only when the
 * doctor taps send. Uses the web's approved visit-summary templates
 * (GOBUZZ_OPD_SUMMARY_TEMPLATE_NAME; ..._UPDATE_... for a resend).
 */
export const sendMyNotes = async (req: Request, res: Response): Promise<void> => {
  try {
    const actorId = getClinicalActor(req, res);
    if (actorId === null) return;
    const own = await loadOwnAppointment(req, res);
    if (!own) return;
    const { appt } = own;
    if (appt.prnNumber == null) {
      res.status(409).json({ error: 'Save the OPD note before sending it.' });
      return;
    }
    // The same PDF the web's Print / WhatsApp builds: the visit's OPDAssessment,
    // else a DoctorNote from an earlier app version.
    let summary: Awaited<ReturnType<typeof renderVisitSummaryForAppointment>>;
    try {
      summary = await renderVisitSummaryForAppointment(appt.id);
    } catch (e) {
      if (e instanceof VisitSummaryError) {
        res.status(e.status).json({ error: e.message });
        return;
      }
      throw e;
    }
    const previous = await prisma.appAuditLog.count({ where: { ...VISIT_SUMMARY_SEND_AUDIT, entityId: String(appt.id) } });
    const first = process.env.GOBUZZ_OPD_SUMMARY_TEMPLATE_NAME;
    const templateName = previous > 0 ? process.env.GOBUZZ_OPD_SUMMARY_UPDATE_TEMPLATE_NAME || first : first;
    if (!templateName) {
      res.status(503).json({ error: 'The visit-summary WhatsApp template is not set up on the server (GOBUZZ_OPD_SUMMARY_TEMPLATE_NAME).' });
      return;
    }
    const templateLang =
      previous > 0
        ? process.env.GOBUZZ_OPD_SUMMARY_UPDATE_TEMPLATE_LANG || process.env.GOBUZZ_OPD_SUMMARY_TEMPLATE_LANG || 'en'
        : process.env.GOBUZZ_OPD_SUMMARY_TEMPLATE_LANG || 'en';
    const stored = savePrivateFile(summary.buffer, summary.fileName);
    const sent = await sendVisitPdf({
      appt,
      doctorName: summary.doctorName && summary.doctorName !== '-' ? summary.doctorName : appt.doctorName ?? 'your doctor',
      filePath: stored.filePath,
      displayName: summary.fileName,
      templateName,
      templateLang,
    });
    await auditLog(req, {
      ...VISIT_SUMMARY_SEND_AUDIT,
      entityId: appt.id,
      payload: { prn: appt.prnNumber, date: appt.date, template: previous > 0 ? 'updated' : 'initial', templateName, sentTo: sent.sentTo, messageId: sent.messageId, via: 'mobile' },
    });
    res.status(200).json({ data: { sentTo: sent.sentTo, sentAt: new Date() } });
  } catch (error) {
    if (error instanceof SendError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    console.error('[opd:my-queue:send-notes] failed:', error);
    res.status(500).json({ error: 'Failed to send the consultation summary' });
  }
};

/**
 * GET /api/opd/my-estimates?prn= — the counselling estimates this doctor has
 * raised (optionally for one patient), newest first, with the admission a
 * confirmed estimate was referred to. Read-only; raising and referring use the
 * existing /api/estimation endpoints. Users without a Doctor row must pass a PRN.
 */
export const getMyEstimates = async (req: Request, res: Response): Promise<void> => {
  try {
    const doctor = await currentDoctor(req);
    const prnRaw = String(req.query.prn ?? '').trim();
    const prn = /^\d+$/.test(prnRaw) ? Number(prnRaw) : null;
    if (!doctor && prn === null) {
      res.status(403).json({ error: 'Only doctors have estimates' });
      return;
    }
    const rows = await prisma.estimationDetails.findMany({
      where: {
        NOT: { estimationId: 'emergency' },
        ...(doctor ? { consultantId: doctor.id } : {}),
        ...(prn !== null ? { patientUHID: prn } : {}),
      },
      orderBy: { id: 'desc' },
      take: prn !== null ? 30 : 100,
      select: {
        id: true, estimationId: true, patientName: true, patientUHID: true, estimationName: true,
        estimationType: true, statusOfEstimation: true, estimationStatus: true, estimationPreferredDate: true,
        estimatedDate: true, estimationCreatedTime: true, totalEstimationAmount: true, surgeryTime: true,
        totalDaysStay: true, icuStay: true, remarks: true, rejectReason: true, feedback: true,
      },
    });
    const admissions = rows.length
      ? await prisma.ipdAdmission.findMany({
          where: { referralEstimationId: { in: rows.map((r) => r.estimationId) }, status: { not: 'cancelled' } },
          orderBy: { createdAt: 'desc' },
          select: { referralEstimationId: true, admissionNo: true, status: true },
        })
      : [];
    const admissionOf = new Map<string, { admissionNo: string | null; status: string }>();
    for (const a of admissions) {
      if (a.referralEstimationId && !admissionOf.has(a.referralEstimationId)) admissionOf.set(a.referralEstimationId, { admissionNo: a.admissionNo, status: a.status });
    }
    res.status(200).json({
      data: rows.map((r) => ({
        ...r,
        status: r.statusOfEstimation ?? 'pending',
        admission: admissionOf.get(r.estimationId) ?? null,
      })),
    });
  } catch (error) {
    console.error('[opd:my-estimates] failed:', error);
    res.status(500).json({ error: 'Failed to load estimates' });
  }
};

type RxTabletIn = { genericName?: string; brandName?: string; frequency?: string; duration?: string; instructions?: string; quantity?: number; quantityUnit?: string | null };

/** Medicines from the app → Tablet rows; null when empty or a line lacks dose/duration. */
export function cleanTablets(raw: unknown) {
  const tablets = (Array.isArray(raw) ? raw : []) as RxTabletIn[];
  const clean = tablets
    .map((t) => {
      const genericName = String(t?.genericName ?? '').trim();
      const brandName = String(t?.brandName ?? '').trim();
      const unit = typeof t?.quantityUnit === 'string' ? t.quantityUnit.trim().slice(0, 10) : '';
      return {
        genericName: genericName || brandName,
        brandName: brandName || genericName,
        frequency: String(t?.frequency ?? '').trim(),
        duration: String(t?.duration ?? '').trim(),
        instructions: String(t?.instructions ?? '').trim(),
        quantity: Math.max(0, Math.round(Number(t?.quantity) || 0)),
        quantityUnit: unit || null,
      };
    })
    .filter((t) => t.brandName);
  if (!clean.length || clean.some((t) => !t.frequency || !t.duration)) return null;
  return clean;
}

/**
 * POST /api/opd/my-queue/:appointmentId/prescription — sign (save) the visit's
 * prescription WITHOUT messaging the patient. Same record, id format, audit and
 * HMIS sync as the web's POST /api/prescription, minus its automatic WhatsApp:
 * on the app the doctor decides when to send (see send-prescription).
 */
export const signMyPrescription = async (req: Request, res: Response): Promise<void> => {
  try {
    const actorId = getClinicalActor(req, res);
    if (actorId === null) return;
    const own = await loadOwnAppointment(req, res);
    if (!own) return;
    const { appt, doctor } = own;
    if (appt.prnNumber == null) {
      res.status(400).json({ error: 'This visit has no PRN, so a prescription cannot be saved.' });
      return;
    }
    const clean = cleanTablets(req.body?.tablets);
    if (!clean) {
      res.status(400).json({ error: 'Every medicine needs a dose and a duration.' });
      return;
    }
    const prescriptionId = await generatePrescriptionId();
    const rx = await prisma.prescription.create({
      data: {
        prescriptionId,
        prescribedBy: doctor?.name ?? req.user?.username ?? 'Doctor',
        prn: String(appt.prnNumber),
        patientName: appt.patientName,
        prescribedDate: appt.date,
        prescribedById: String(actorId),
        prescribedByKMC: doctor?.kmcNumber ?? null,
        tablets: { create: clean },
      },
      include: { tablets: true },
    });
    await auditLog(req, {
      module: 'prescription', action: 'CREATE', entityType: 'Prescription', entityId: rx.id,
      payload: { prescriptionId, prn: rx.prn, tabletCount: clean.length, appointmentId: appt.id, via: 'mobile', sent: false },
    });
    res.status(201).json({ data: { prescriptionId, id: rx.id } });
    syncPrescriptionToHmis(rx).catch((err) => console.error('HMIS prescription sync failed:', err));
  } catch (error) {
    console.error('[opd:my-queue:prescription] failed:', error);
    res.status(500).json({ error: 'Failed to save the prescription' });
  }
};

/**
 * PUT /api/opd/my-queue/:appointmentId/prescription/:prescriptionId — correct
 * this visit's prescription. Same rules as the web's PUT /api/prescription/:id:
 * only the prescribing doctor, only on the day it was written; the medicine
 * rows are replaced, before/after logged, HMIS re-synced. No WhatsApp.
 */
export const updateMyPrescription = async (req: Request, res: Response): Promise<void> => {
  try {
    const actorId = getClinicalActor(req, res);
    if (actorId === null) return;
    const own = await loadOwnAppointment(req, res);
    if (!own) return;
    const { appt } = own;
    const prescriptionId = String(req.params.prescriptionId ?? '');
    const existing = await prisma.prescription.findUnique({ where: { prescriptionId }, include: { tablets: { orderBy: { id: 'asc' } } } });
    if (!existing || appt.prnNumber == null || existing.prn !== String(appt.prnNumber) || existing.prescribedDate !== appt.date) {
      res.status(404).json({ error: 'That prescription is not part of this visit.' });
      return;
    }
    if (existing.prescribedDate !== todayIst()) {
      res.status(403).json({ error: "Only today's prescriptions can be edited." });
      return;
    }
    if (!(await isPrescriber(req.user as any, existing))) {
      res.status(403).json({ error: 'Only the doctor who wrote this prescription can edit it.' });
      return;
    }
    const clean = cleanTablets(req.body?.tablets);
    if (!clean) {
      res.status(400).json({ error: 'Every medicine needs a dose and a duration.' });
      return;
    }
    const updated = await prisma.$transaction(async (tx) => {
      await tx.tablet.deleteMany({ where: { prescriptionId } });
      return tx.prescription.update({
        where: { prescriptionId },
        data: { tablets: { create: clean } },
        include: { tablets: { orderBy: { id: 'asc' } } },
      });
    });
    const brief = (rows: typeof existing.tablets) =>
      rows.map((t) => ({ genericName: t.genericName, brandName: t.brandName, frequency: t.frequency, duration: t.duration, instructions: t.instructions, quantity: t.quantity }));
    await auditLog(req, {
      module: 'prescription', action: 'UPDATE', entityType: 'Prescription', entityId: existing.id,
      payload: { prescriptionId, prn: existing.prn, appointmentId: appt.id, before: brief(existing.tablets), after: brief(updated.tablets), via: 'mobile' },
    });
    res.status(200).json({ data: { prescriptionId, id: existing.id } });
    syncPrescriptionToHmis(updated, 'prescription_updated').catch((err) => console.error('HMIS prescription sync (update) failed:', err));
  } catch (error) {
    console.error('[opd:my-queue:prescription:update] failed:', error);
    res.status(500).json({ error: 'Failed to update the prescription' });
  }
};
