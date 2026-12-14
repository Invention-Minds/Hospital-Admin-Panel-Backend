import type { Request, Response } from 'express';
import prisma from '../../service/prisma-client';
import { shapeIcuNote, shapeLegacyOpdNote, shapeOpdNote, shapeWardNote } from './clinical-notes';

const MAX_PROGRESS = 40;
const MAX_OPD = 5;

/**
 * GET /api/dietetics/nutrition/admission/:admissionId/clinical-notes —
 * the doctors' notes a dietitian needs, read-only and in full:
 *  - progressNotes: this admission's ward + ICU progress notes, newest first;
 *  - opdNotes: the patient's latest OPD notes (web OPD note form, plus older
 *    DoctorNote records), newest first.
 */
export const getClinicalNotesForAdmission = async (req: Request, res: Response): Promise<void> => {
  try {
    const admissionId = String(req.params.admissionId ?? '');
    const admission = await prisma.ipdAdmission.findUnique({ where: { id: admissionId }, select: { id: true, prn: true } });
    if (!admission) {
      res.status(404).json({ error: 'Admission not found' });
      return;
    }
    const prn = String(admission.prn ?? '').trim();
    const prnNum = /^\d+$/.test(prn) ? Number(prn) : null;

    const [ward, icu, appts] = await Promise.all([
      prisma.ipdProgressNote.findMany({ where: { admissionId }, orderBy: { date: 'desc' }, take: MAX_PROGRESS }),
      prisma.icuProgressNote.findMany({ where: { admissionId }, orderBy: { noteDate: 'desc' }, take: MAX_PROGRESS }),
      prnNum != null
        ? prisma.appointment.findMany({ where: { prnNumber: prnNum }, select: { id: true }, orderBy: { id: 'desc' }, take: 100 })
        : [],
    ]);

    const [opd, legacy] = await Promise.all([
      prn
        ? prisma.oPDAssessment.findMany({
            where: { OR: [{ uhId: prn }, ...(appts.length ? [{ appointmentId: { in: appts.map((a) => a.id) } }] : [])] },
            orderBy: { id: 'desc' },
            take: MAX_OPD,
          })
        : [],
      prnNum != null ? prisma.doctorNote.findMany({ where: { prn: prnNum }, orderBy: { id: 'desc' }, take: MAX_OPD }) : [],
    ]);

    const doctorIds = [...new Set(legacy.map((n) => n.doctorId).filter((d): d is number => d != null))];
    const doctors = doctorIds.length ? await prisma.doctor.findMany({ where: { id: { in: doctorIds } }, select: { id: true, name: true } }) : [];
    const doctorName = new Map(doctors.map((d) => [d.id, d.name]));

    const progressNotes = [...ward.map(shapeWardNote), ...icu.map(shapeIcuNote)]
      .filter((n) => n.lines.length)
      .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
      .slice(0, MAX_PROGRESS);

    // A visit with a web OPD note shows that one; older DoctorNotes fill in other dates.
    const opdShaped = opd.map(shapeOpdNote).filter((n) => n.lines.length);
    const opdDates = new Set(opdShaped.map((n) => n.date));
    const legacyShaped = legacy
      .filter((n) => !opdDates.has(n.date))
      .map((n) => shapeLegacyOpdNote(n as any, n.doctorId != null ? doctorName.get(n.doctorId) ?? null : null))
      .filter((n) => n.lines.length);
    const opdNotes = [...opdShaped, ...legacyShaped]
      .sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')))
      .slice(0, MAX_OPD);

    res.status(200).json({ progressNotes, opdNotes });
  } catch (error) {
    console.error('[dietetics] getClinicalNotesForAdmission failed:', error);
    res.status(500).json({ error: "Failed to load the doctors' notes" });
  }
};
