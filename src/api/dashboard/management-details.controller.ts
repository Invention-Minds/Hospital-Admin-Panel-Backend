import { Request, Response } from 'express';
import prisma from '../../service/prisma-client';
import { auditLog } from '../../service/app-audit';
import { dashboardDate, istClock } from './management.controller';

// GET /api/dashboard/management/details?metric=…&date=YYYY-MM-DD
//
// The patients behind a management dashboard tile. Management + super admin
// only (enforced at the route); every look is written to the audit log because
// it lists patient names. Same day boundaries (IST) and the same rules as the
// tile's count, so the list matches the number. Capped at MAX_ROWS.

export const DETAIL_METRICS = ['footfall', 'beds', 'discharges', 'ot', 'er'] as const;
export type DetailMetric = (typeof DETAIL_METRICS)[number];
export const MAX_ROWS = 500;

const SIGNED = ['SIGNED', 'DELIVERED'];
const OPEN_ER = ['arrived', 'stabilized'];

export type DetailColumn = { key: string; label: string };
export type DetailResult = {
  metric: DetailMetric;
  date: string;
  title: string;
  /** "as of now" metrics ignore the chosen date. */
  asOfNow: boolean;
  columns: DetailColumn[];
  rows: Record<string, string | number | null>[];
  total: number;
  truncated: boolean;
  /** Beds only: occupancy per ward. */
  wards?: { ward: string; occupied: number; total: number; percent: number }[];
};

export function isDetailMetric(x: unknown): x is DetailMetric {
  return typeof x === 'string' && (DETAIL_METRICS as readonly string[]).includes(x);
}

const hhmm = (d: Date | null | undefined) =>
  d ? d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' }) : null;
const ymd = (d: Date | null | undefined) =>
  d ? d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) : null;
const minutes = (a: Date | null, b: Date | null) => (a && b ? Math.max(0, Math.round((b.getTime() - a.getTime()) / 60000)) : null);

/** Patient names for IPD rows, which only carry a PRN. */
async function namesByPrn(prns: (string | null | undefined)[]): Promise<Map<string, string>> {
  const nums = [...new Set(prns.map((p) => Number(p)).filter(Number.isFinite))];
  if (!nums.length) return new Map();
  const people = await prisma.patientDetails.findMany({ where: { prn: { in: nums } }, select: { prn: true, name: true } });
  return new Map(people.map((p) => [String(p.prn), p.name]));
}

function capped<T>(rows: T[]): { rows: T[]; total: number; truncated: boolean } {
  return { rows: rows.slice(0, MAX_ROWS), total: rows.length, truncated: rows.length > MAX_ROWS };
}

export async function buildDetails(metric: DetailMetric, date: string): Promise<DetailResult> {
  const clock = istClock(date);
  const from = clock.start(date);
  const to = clock.end(date);

  if (metric === 'footfall') {
    const [opd, ipd, er, dayCare] = await Promise.all([
      prisma.appointment.findMany({
        where: { date },
        select: { time: true, patientName: true, prnNumber: true, department: true, doctorName: true, status: true },
        orderBy: { id: 'asc' },
      }),
      prisma.ipdAdmission.findMany({
        where: { admissionDate: { gte: from, lte: to } },
        select: { admissionDate: true, admissionTime: true, prn: true, department: true, admittingDoctor: true, status: true },
      }),
      prisma.emergency.findMany({
        where: { createdAt: { gte: from, lte: to } },
        select: { createdAt: true, patientName: true, patientPrn: true, triageCategory: true, status: true },
      }),
      prisma.dayCareSession.findMany({
        where: { createdAt: { gte: from, lte: to } },
        select: { createdAt: true, patientName: true, prn: true, procedureType: true, consultantName: true, status: true },
      }),
    ]);
    const names = await namesByPrn(ipd.map((a) => a.prn));
    const rows = [
      ...opd.map((a) => ({ time: a.time, type: 'OPD', patient: a.patientName, prn: a.prnNumber ?? null, department: a.department, doctor: a.doctorName, status: a.status })),
      ...ipd.map((a) => ({ time: a.admissionTime || hhmm(a.admissionDate), type: 'IPD', patient: names.get(String(a.prn)) ?? null, prn: a.prn, department: a.department, doctor: a.admittingDoctor, status: a.status })),
      ...er.map((e) => ({ time: hhmm(e.createdAt), type: 'ER', patient: e.patientName, prn: e.patientPrn, department: `Triage ${e.triageCategory}`, doctor: null, status: e.status })),
      ...dayCare.map((d) => ({ time: hhmm(d.createdAt), type: 'Day care', patient: d.patientName, prn: d.prn, department: d.procedureType, doctor: d.consultantName, status: d.status })),
    ];
    return {
      metric, date, title: 'Footfall', asOfNow: false,
      columns: [
        { key: 'time', label: 'Time' }, { key: 'type', label: 'Type' }, { key: 'patient', label: 'Patient' }, { key: 'prn', label: 'PRN' },
        { key: 'department', label: 'Department' }, { key: 'doctor', label: 'Doctor' }, { key: 'status', label: 'Status' },
      ],
      ...capped(rows),
    };
  }

  if (metric === 'beds') {
    const [wards, beds] = await Promise.all([
      prisma.ipdWard.findMany({ select: { id: true, wardName: true } }),
      prisma.ipdBed.findMany({ select: { id: true, bedNumber: true, wardId: true, status: true } }),
    ]);
    const occupied = beds.filter((b) => b.status === 'occupied');
    const admissions = occupied.length
      ? await prisma.ipdAdmission.findMany({
          where: { bedId: { in: occupied.map((b) => b.id) }, discharge: { is: null } },
          select: { bedId: true, prn: true, admissionDate: true, admittingDoctor: true, department: true },
          orderBy: { admissionDate: 'desc' },
        })
      : [];
    const byBed = new Map<string, (typeof admissions)[number]>();
    for (const a of admissions) if (a.bedId && !byBed.has(a.bedId)) byBed.set(a.bedId, a);
    const names = await namesByPrn(admissions.map((a) => a.prn));
    const wardName = new Map(wards.map((w) => [w.id, w.wardName]));

    const per = new Map<string, { occupied: number; total: number }>();
    for (const b of beds) {
      const w = per.get(b.wardId) ?? { occupied: 0, total: 0 };
      w.total++;
      if (b.status === 'occupied') w.occupied++;
      per.set(b.wardId, w);
    }
    const wardRows = [...per]
      .map(([id, v]) => ({ ward: wardName.get(id) ?? 'Unknown ward', ...v, percent: v.total ? Math.round((v.occupied / v.total) * 100) : 0 }))
      .sort((a, b) => b.percent - a.percent || b.occupied - a.occupied);

    const rows = occupied
      .map((b) => {
        const a = byBed.get(b.id);
        return {
          ward: wardName.get(b.wardId) ?? 'Unknown ward',
          bed: b.bedNumber,
          patient: a ? names.get(String(a.prn)) ?? null : null,
          prn: a?.prn ?? null,
          admitted: ymd(a?.admissionDate),
          doctor: a?.admittingDoctor ?? null,
          department: a?.department ?? null,
        };
      })
      .sort((x, y) => x.ward.localeCompare(y.ward) || String(x.bed).localeCompare(String(y.bed), undefined, { numeric: true }));
    return {
      metric, date, title: 'Occupied beds', asOfNow: true,
      columns: [
        { key: 'ward', label: 'Ward' }, { key: 'bed', label: 'Bed' }, { key: 'patient', label: 'Patient' }, { key: 'prn', label: 'PRN' },
        { key: 'admitted', label: 'Admitted' }, { key: 'doctor', label: 'Doctor' }, { key: 'department', label: 'Department' },
      ],
      ...capped(rows),
      wards: wardRows,
    };
  }

  if (metric === 'discharges') {
    const list = await prisma.ipdDischarge.findMany({
      where: { dischargeDate: { gte: from, lte: to } },
      select: {
        dischargeDate: true, dischargeTime: true, dischargeType: true, summaryStatus: true,
        admission: { select: { prn: true, admittingDoctor: true, department: true, ward: { select: { wardName: true } }, bed: { select: { bedNumber: true } } } },
      },
      orderBy: { dischargeDate: 'asc' },
    });
    const names = await namesByPrn(list.map((d) => d.admission.prn));
    const rows = list.map((d) => ({
      time: d.dischargeTime || hhmm(d.dischargeDate),
      patient: names.get(String(d.admission.prn)) ?? null,
      prn: d.admission.prn,
      ward: [d.admission.ward?.wardName, d.admission.bed?.bedNumber].filter(Boolean).join(' · ') || null,
      doctor: d.admission.admittingDoctor,
      type: d.dischargeType,
      summary: SIGNED.includes(d.summaryStatus) ? 'Signed' : 'Pending',
    }));
    return {
      metric, date, title: 'Discharges', asOfNow: false,
      columns: [
        { key: 'time', label: 'Time' }, { key: 'patient', label: 'Patient' }, { key: 'prn', label: 'PRN' }, { key: 'ward', label: 'Ward · bed' },
        { key: 'doctor', label: 'Doctor' }, { key: 'type', label: 'Type' }, { key: 'summary', label: 'Summary' },
      ],
      ...capped(rows),
    };
  }

  if (metric === 'ot') {
    const list = await prisma.otSchedule.findMany({
      where: { date: { gte: from, lte: to }, status: { not: 'CANCELLED' } },
      select: {
        plannedStart: true, plannedEnd: true, actualStart: true, actualEnd: true, patientName: true, prn: true,
        procedureName: true, surgeonName: true, status: true, otRoom: { select: { name: true } },
      },
      orderBy: { plannedStart: 'asc' },
    });
    const rows = list.map((o) => ({
      start: hhmm(o.plannedStart),
      room: o.otRoom?.name ?? null,
      patient: o.patientName,
      prn: o.prn,
      procedure: o.procedureName,
      surgeon: o.surgeonName,
      planned: minutes(o.plannedStart, o.plannedEnd),
      actual: minutes(o.actualStart, o.actualEnd),
      status: o.status,
    }));
    return {
      metric, date, title: 'OT cases', asOfNow: false,
      columns: [
        { key: 'start', label: 'Planned start' }, { key: 'room', label: 'Room' }, { key: 'patient', label: 'Patient' }, { key: 'prn', label: 'PRN' },
        { key: 'procedure', label: 'Procedure' }, { key: 'surgeon', label: 'Surgeon' }, { key: 'planned', label: 'Planned min' },
        { key: 'actual', label: 'Actual min' }, { key: 'status', label: 'Status' },
      ],
      ...capped(rows),
    };
  }

  // er — same rule as the "Active emergencies" tile: still open, arrived in the last 24 hours.
  const list = await prisma.emergency.findMany({
    where: { status: { in: OPEN_ER }, createdAt: { gte: new Date(Date.now() - 24 * 3600_000) } },
    select: { createdAt: true, patientName: true, patientPrn: true, triageCategory: true, presentingComplaint: true, status: true },
    orderBy: { createdAt: 'desc' },
  });
  const rows = list.map((e) => ({
    arrived: `${ymd(e.createdAt)} ${hhmm(e.createdAt)}`,
    patient: e.patientName,
    prn: e.patientPrn,
    triage: e.triageCategory,
    complaint: e.presentingComplaint,
    status: e.status,
  }));
  return {
    metric, date, title: 'Active emergencies (last 24 hours)', asOfNow: true,
    columns: [
      { key: 'arrived', label: 'Arrived' }, { key: 'patient', label: 'Patient' }, { key: 'prn', label: 'PRN' },
      { key: 'triage', label: 'Triage' }, { key: 'complaint', label: 'Complaint' }, { key: 'status', label: 'Status' },
    ],
    ...capped(rows),
  };
}

export const getManagementDetails = async (req: Request, res: Response): Promise<void> => {
  try {
    const metric = req.query.metric;
    if (!isDetailMetric(metric)) {
      res.status(400).json({ error: `metric must be one of: ${DETAIL_METRICS.join(', ')}` });
      return;
    }
    const date = dashboardDate(req.query.date);
    if (!date) {
      res.status(400).json({ error: 'Pick a date from the last year, not in the future (YYYY-MM-DD).' });
      return;
    }
    const data = await buildDetails(metric, date);
    await auditLog(req, {
      module: 'management-dashboard',
      action: 'VIEW',
      entityType: 'DashboardTile',
      entityId: metric,
      payload: { date, rows: data.rows.length },
    });
    res.set('Cache-Control', 'private, no-store').json({ data });
  } catch (err) {
    console.error('[dashboard.management.details] error:', err);
    res.status(500).json({ error: 'Failed to load the list' });
  }
};
