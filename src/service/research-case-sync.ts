import { Prisma } from '@prisma/client';
import prisma from './prisma-client';
import { splitPlan } from '../api/opd/opd-diagnosis';

/**
 * Research case studies — auto-builder.
 *
 * For every doctor this walks their OPD assessments and IPD admissions (last
 * CASE_STUDY_BACKFILL_DAYS) in time order and groups them into cases. Research
 * doctors (Doctor.isResearchDoctor) review the cases of all doctors:
 *
 *   • An OPD visit with a follow-up advised starts a case (ONGOING).
 *   • A later OPD visit / admission for the same patient with the same doctor
 *     joins the open case. A visit with no further follow-up closes it (READY).
 *   • An admission starts a case on its own too (IP path). Discharge without a
 *     follow-up date closes it; with one, the case waits for that follow-up.
 *   • If the follow-up is missed by more than the grace period, the case closes
 *     as LOST_TO_FOLLOWUP — many patients never come back.
 *   • Single OPD visits with no follow-up advised are skipped (no progress).
 *
 * The AI write-up is NOT generated here — only when a research doctor asks
 * (a case per follow-up patient hospital-wide would be too many to draft).
 *
 * Idempotent: ResearchCaseEncounter (sourceType, sourceId) is unique, so an
 * encounter is linked once and re-running the sync only processes new rows.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export const GRACE_DAYS = Math.max(0, Number(process.env.CASE_STUDY_GRACE_DAYS ?? 7) || 7);
const BACKFILL_DAYS = Math.max(0, Number(process.env.CASE_STUDY_BACKFILL_DAYS ?? 90) || 90);
/** Follow-up text that is present but has no recognisable duration. */
const DEFAULT_FOLLOWUP_DAYS = 14;

const NO_FOLLOWUP = /^(no|nil|none|na|n\/a|-+|sos|not required|prn)$/i;

/**
 * '5 days' | '1 week' | '1 month' | '3 months' | custom text → days, or null
 * when no follow-up was advised.
 */
export function followUpDays(text: string | null | undefined): number | null {
  const t = (text ?? '').trim();
  if (!t || NO_FOLLOWUP.test(t)) return null;
  const m = t.match(/(\d+(?:\.\d+)?)\s*(d|day|days|w|wk|wks|week|weeks|m|mo|mon|month|months|y|yr|yrs|year|years)\b/i);
  if (!m) {
    if (/week/i.test(t)) return 7;
    if (/month/i.test(t)) return 30;
    if (/year/i.test(t)) return 365;
    return DEFAULT_FOLLOWUP_DAYS;
  }
  const n = Number(m[1]);
  const u = m[2].toLowerCase();
  if (u.startsWith('d')) return Math.round(n);
  if (u.startsWith('w')) return Math.round(n * 7);
  if (u.startsWith('y')) return Math.round(n * 365);
  return Math.round(n * 30);
}

export function ageBand(age: string | number | null | undefined): string | null {
  const n = typeof age === 'number' ? age : parseInt(String(age ?? '').trim(), 10);
  if (!Number.isFinite(n) || n < 0) return null;
  if (n < 1) return '<1';
  if (n < 10) return '1-9';
  const lo = Math.floor(n / 10) * 10;
  return lo >= 80 ? '80+' : `${lo}-${lo + 9}`;
}

const normKey = (v: unknown): string | null => {
  const s = v == null ? '' : String(v).trim();
  return s && s !== '0' ? s : null;
};

type Ev =
  | { kind: 'OPD'; id: string; at: Date; patientKey: string; followDays: number | null; diagnosis: string; age: string | null; gender: string | null; department: string | null }
  | { kind: 'IPD'; id: string; at: Date; patientKey: string; diagnosis: string; department: string | null; discharge: { at: Date; followUpDate: Date | null; dischargeType: string; finalDiagnosis: string } | null };

interface OpenCase {
  id: string;
  nextDueAt: Date | null;
  visitCount: number;
}

const isUniqueViolation = (e: unknown) =>
  e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';

/** Apply a discharge to an open case: wait for the follow-up, or close now. */
function dischargeUpdate(d: NonNullable<Extract<Ev, { kind: 'IPD' }>['discharge']>): Prisma.ResearchCaseUpdateInput {
  const expired = /expired|death/i.test(d.dischargeType);
  if (d.followUpDate && !expired) {
    return { nextDueAt: d.followUpDate, outcome: 'DISCHARGED', diagnosisText: d.finalDiagnosis || undefined };
  }
  return {
    status: 'READY', closeReason: 'DISCHARGED', closedAt: d.at, nextDueAt: null,
    outcome: expired ? 'EXPIRED' : 'DISCHARGED',
    diagnosisText: d.finalDiagnosis || undefined,
  };
}

export interface SyncResult { doctorId: number; created: number; attached: number; closed: number }

export async function syncResearchCasesForDoctor(doctorId: number, now = new Date()): Promise<SyncResult> {
  const result: SyncResult = { doctorId, created: 0, attached: 0, closed: 0 };
  const doctor = await prisma.doctor.findUnique({
    where: { id: doctorId },
    select: { id: true, departmentName: true },
  });
  if (!doctor) return result;

  // Rolling window: anything older is either linked already or out of scope.
  const since = new Date(now.getTime() - BACKFILL_DAYS * DAY_MS);

  const [assessments, admissions] = await Promise.all([
    prisma.oPDAssessment.findMany({
      where: { doctorId, createdAt: { gte: since } },
      select: { id: true, appointmentId: true, uhId: true, age: true, gender: true, department: true, treatmentPlan: true, followUp: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.ipdAdmission.findMany({
      where: { admittingDoctorId: doctorId, admissionDate: { gte: since }, status: { notIn: ['PROPOSED', 'BED_REQUESTED', 'BED_ACCEPTED', 'cancelled', 'CANCELLED'] } },
      select: {
        id: true, prn: true, admissionDate: true, diagnosis: true, department: true,
        discharge: { select: { dischargeDate: true, followUpDate: true, dischargeType: true, finalDiagnosis: true } },
      },
      orderBy: { admissionDate: 'asc' },
    }),
  ]);

  const apptIds = assessments.map((a) => a.appointmentId).filter((x): x is number => typeof x === 'number');
  const appts = apptIds.length
    ? await prisma.appointment.findMany({ where: { id: { in: apptIds } }, select: { id: true, prnNumber: true } })
    : [];
  const prnByAppt = new Map(appts.map((a) => [a.id, a.prnNumber]));

  const linked = await prisma.researchCaseEncounter.findMany({
    where: {
      OR: [
        { sourceType: 'OPD', sourceId: { in: assessments.map((a) => String(a.id)) } },
        { sourceType: 'IPD', sourceId: { in: admissions.map((a) => a.id) } },
      ],
    },
    select: { sourceType: true, sourceId: true },
  });
  const linkedSet = new Set(linked.map((l) => `${l.sourceType}:${l.sourceId}`));

  const events: Ev[] = [];
  for (const a of assessments) {
    if (linkedSet.has(`OPD:${a.id}`)) continue;
    const patientKey = normKey(a.appointmentId != null ? prnByAppt.get(a.appointmentId) : null) ?? normKey(a.uhId);
    if (!patientKey) continue;
    events.push({
      kind: 'OPD', id: String(a.id), at: a.createdAt, patientKey,
      followDays: followUpDays(a.followUp),
      diagnosis: splitPlan(a.treatmentPlan?.startsWith('data:') ? '' : a.treatmentPlan).diagnosis,
      age: a.age, gender: a.gender, department: a.department,
    });
  }
  for (const a of admissions) {
    if (linkedSet.has(`IPD:${a.id}`)) continue;
    const patientKey = normKey(a.prn);
    if (!patientKey) continue;
    events.push({
      kind: 'IPD', id: a.id, at: a.admissionDate, patientKey, diagnosis: a.diagnosis ?? '', department: a.department,
      discharge: a.discharge
        ? { at: a.discharge.dischargeDate, followUpDate: a.discharge.followUpDate, dischargeType: a.discharge.dischargeType, finalDiagnosis: a.discharge.finalDiagnosis ?? '' }
        : null,
    });
  }
  events.sort((x, y) => x.at.getTime() - y.at.getTime());

  // Open cases for this doctor, keyed by patient.
  const ongoing = await prisma.researchCase.findMany({
    where: { doctorId, status: 'ONGOING' },
    select: { id: true, patientKey: true, nextDueAt: true, visitCount: true },
  });
  const open = new Map<string, OpenCase>(ongoing.map((c) => [c.patientKey, { id: c.id, nextDueAt: c.nextDueAt, visitCount: c.visitCount }]));

  const closeMissed = async (key: string, c: OpenCase) => {
    const closedAt = new Date(c.nextDueAt!.getTime() + GRACE_DAYS * DAY_MS);
    await prisma.researchCase.update({
      where: { id: c.id },
      data: { status: 'READY', closeReason: 'FOLLOWUP_MISSED', outcome: 'LOST_TO_FOLLOWUP', closedAt, nextDueAt: null },
    });
    open.delete(key);
    result.closed++;
  };

  for (const ev of events) {
    let c = open.get(ev.patientKey);
    // The patient came back only after this case had already lapsed.
    if (c?.nextDueAt && c.nextDueAt.getTime() + GRACE_DAYS * DAY_MS < ev.at.getTime()) {
      await closeMissed(ev.patientKey, c);
      c = undefined;
    }

    try {
      if (c) {
        const data: Prisma.ResearchCaseUpdateInput = {
          lastVisitAt: ev.at,
          visitCount: { increment: 1 },
          encounters: { create: { sourceType: ev.kind, sourceId: ev.id, occurredAt: ev.at } },
        };
        if (ev.diagnosis) data.diagnosisText = ev.diagnosis;
        if (ev.kind === 'OPD') {
          if (ev.followDays != null) data.nextDueAt = new Date(ev.at.getTime() + ev.followDays * DAY_MS);
          else Object.assign(data, { status: 'READY', closeReason: 'NO_FURTHER_FOLLOWUP', closedAt: ev.at, nextDueAt: null });
        } else {
          // Inpatient: never "missed" while admitted.
          Object.assign(data, ev.discharge ? dischargeUpdate(ev.discharge) : { nextDueAt: null });
          if (ev.discharge?.finalDiagnosis) data.diagnosisText = ev.discharge.finalDiagnosis;
        }
        const upd = await prisma.researchCase.update({ where: { id: c.id }, data, select: { status: true, nextDueAt: true, visitCount: true } });
        result.attached++;
        if (upd.status !== 'ONGOING') { open.delete(ev.patientKey); result.closed++; }
        else open.set(ev.patientKey, { id: c.id, nextDueAt: upd.nextDueAt, visitCount: upd.visitCount });
        continue;
      }

      // No open case — does this encounter start one?
      if (ev.kind === 'OPD' && ev.followDays == null) continue;
      const base: Prisma.ResearchCaseCreateInput = {
        doctorId,
        patientKey: ev.patientKey,
        department: ev.department ?? doctor.departmentName,
        startedAt: ev.at,
        lastVisitAt: ev.at,
        diagnosisText: ev.diagnosis || null,
        encounters: { create: { sourceType: ev.kind, sourceId: ev.id, occurredAt: ev.at } },
      };
      if (ev.kind === 'OPD') {
        Object.assign(base, {
          ageBand: ageBand(ev.age), gender: ev.gender || null,
          nextDueAt: new Date(ev.at.getTime() + (ev.followDays as number) * DAY_MS),
        });
      } else {
        // Patient.gender is a numeric code with no shared mapping — age only.
        const prn = Number(ev.patientKey);
        const pt = Number.isInteger(prn) ? await prisma.patient.findUnique({ where: { prn }, select: { age: true } }) : null;
        Object.assign(base, { ageBand: ageBand(pt?.age ?? null), nextDueAt: null });
        if (ev.discharge) Object.assign(base, dischargeUpdate(ev.discharge));
      }
      const created = await prisma.researchCase.create({ data: base, select: { id: true, status: true, nextDueAt: true } });
      result.created++;
      if (created.status === 'ONGOING') open.set(ev.patientKey, { id: created.id, nextDueAt: created.nextDueAt, visitCount: 1 });
    } catch (e) {
      // Another sync linked this encounter first.
      if (isUniqueViolation(e)) continue;
      throw e;
    }
  }

  // Admissions already linked while the patient was inside: pick up discharges.
  const waitingIpd = await prisma.researchCase.findMany({
    where: { doctorId, status: 'ONGOING', nextDueAt: null },
    select: { id: true, patientKey: true, encounters: { where: { sourceType: 'IPD' }, orderBy: { occurredAt: 'desc' }, take: 1, select: { sourceId: true } } },
  });
  for (const w of waitingIpd) {
    const admId = w.encounters[0]?.sourceId;
    if (!admId) continue;
    const d = await prisma.ipdDischarge.findUnique({
      where: { admissionId: admId },
      select: { dischargeDate: true, followUpDate: true, dischargeType: true, finalDiagnosis: true },
    });
    if (!d) continue;
    const upd = await prisma.researchCase.update({
      where: { id: w.id },
      data: dischargeUpdate({ at: d.dischargeDate, followUpDate: d.followUpDate, dischargeType: d.dischargeType, finalDiagnosis: d.finalDiagnosis ?? '' }),
      select: { status: true },
    });
    if (upd.status !== 'ONGOING') result.closed++;
  }

  // Follow-ups missed past the grace period.
  const lapsed = await prisma.researchCase.updateMany({
    where: { doctorId, status: 'ONGOING', nextDueAt: { lt: new Date(now.getTime() - GRACE_DAYS * DAY_MS) } },
    data: { status: 'READY', closeReason: 'FOLLOWUP_MISSED', outcome: 'LOST_TO_FOLLOWUP', closedAt: now, nextDueAt: null },
  });
  result.closed += lapsed.count;

  return result;
}

/** Every doctor with an OPD visit or admission in the window, or an open case. */
export async function syncAllDoctors(now = new Date()): Promise<SyncResult[]> {
  const since = new Date(now.getTime() - BACKFILL_DAYS * DAY_MS);
  const [opd, ipd, open] = await Promise.all([
    prisma.oPDAssessment.groupBy({ by: ['doctorId'], where: { createdAt: { gte: since }, doctorId: { not: null } } }),
    prisma.ipdAdmission.groupBy({ by: ['admittingDoctorId'], where: { admissionDate: { gte: since }, admittingDoctorId: { not: null } } }),
    prisma.researchCase.groupBy({ by: ['doctorId'], where: { status: 'ONGOING' } }),
  ]);
  const ids = new Set<number>();
  opd.forEach((r) => r.doctorId != null && ids.add(r.doctorId));
  ipd.forEach((r) => r.admittingDoctorId != null && ids.add(r.admittingDoctorId));
  open.forEach((r) => ids.add(r.doctorId));
  const out: SyncResult[] = [];
  for (const id of ids) {
    const d = { id };
    try {
      out.push(await syncResearchCasesForDoctor(d.id, now));
    } catch (e) {
      console.error(`[research-case] sync failed for doctor ${d.id}:`, (e as Error).message);
    }
  }
  return out;
}

/**
 * Start a case by hand from a single OPD visit the auto-builder skipped
 * (no follow-up advised). Goes straight to READY.
 */
export async function createManualCase(assessmentId: number): Promise<string> {
  const a = await prisma.oPDAssessment.findUnique({
    where: { id: assessmentId },
    select: { id: true, doctorId: true, appointmentId: true, uhId: true, age: true, gender: true, department: true, treatmentPlan: true, createdAt: true },
  });
  if (!a || a.doctorId == null) throw Object.assign(new Error('Visit not found'), { status: 404 });
  const doctorId = a.doctorId;
  const appt = a.appointmentId ? await prisma.appointment.findUnique({ where: { id: a.appointmentId }, select: { prnNumber: true } }) : null;
  const patientKey = normKey(appt?.prnNumber) ?? normKey(a.uhId);
  if (!patientKey) throw Object.assign(new Error('This visit has no patient number'), { status: 400 });
  try {
    const c = await prisma.researchCase.create({
      data: {
        doctorId, patientKey, department: a.department, ageBand: ageBand(a.age), gender: a.gender || null,
        status: 'READY', closeReason: 'MANUAL', closedAt: new Date(), startedAt: a.createdAt, lastVisitAt: a.createdAt,
        diagnosisText: splitPlan(a.treatmentPlan?.startsWith('data:') ? '' : a.treatmentPlan).diagnosis || null,
        encounters: { create: { sourceType: 'OPD', sourceId: String(a.id), occurredAt: a.createdAt } },
      },
      select: { id: true },
    });
    return c.id;
  } catch (e) {
    if (isUniqueViolation(e)) throw Object.assign(new Error('This visit is already part of a case study'), { status: 409 });
    throw e;
  }
}
