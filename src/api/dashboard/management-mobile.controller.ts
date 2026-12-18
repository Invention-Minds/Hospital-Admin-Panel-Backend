import { Request, Response } from 'express';
import moment from 'moment-timezone';
import prisma from '../../service/prisma-client';
import { buildManagementSummary, istClock, type DayClock, type ManagementSummary } from './management.controller';

// Management dashboard for the mobile app. Built on the web's
// /management/summary numbers, counted in hospital time (IST), limited to
// management at the route (requireRole), and reworked for management:
//   - no IT items (HMIS sync failures stay on the web for IT);
//   - no money figures: billing and collections are in the HMIS, not DocMinds;
//   - ER "now" = cases still open that arrived in the last 24 hours (old
//     cases never closed would otherwise inflate it);
//   - added: overdue complaints, open serious incidents, full wards, patient
//     feedback (NPS), average length of stay, occupancy by ward, OPD new vs
//     follow-up.
// Cached briefly per date: the summary reads 30 days of visits.

const TZ = 'Asia/Kolkata';
const CACHE_MS = 60_000;
const cache = new Map<string, { at: number; data: MobileManagementSummary }>();

/** Who sees the dashboard in the app: admins of type Management (plus super_admin, which requireRole lets through). */
export const MANAGEMENT_ADMIN_TYPES = ['Management'];

/** Alert types that are IT/operations work, not management's. */
const IT_ALERTS = new Set(['hmis-dead']);
const FULL_WARD_PERCENT = 95;
const OPEN_ER = ['arrived', 'stabilized'];

export type MobileAlert = { type: string; severity: 'high' | 'medium' | 'low'; title: string; message: string; count: number };

export type MobileExtras = {
  opdMix: { newPatients: number; followUps: number; revisits: number };
  erNow: { total: number; red: number; window: 'last24h' | 'that-day' };
  feedback: { nps: number | null; responses: number; promoters: number; detractors: number };
  lengthOfStay: { averageDays: number | null; discharges: number };
  wards: { name: string; occupied: number; total: number; percent: number }[];
  extraAlerts: MobileAlert[];
};

export type MobileManagementSummary = Pick<
  ManagementSummary,
  'date' | 'footfallToday' | 'bedOccupancy' | 'discharges' | 'otUtilization' | 'doctorLeaderboard' | 'footfallTrend30d' | 'admissionsVsDischarges30d'
> &
  Omit<MobileExtras, 'extraAlerts'> & { alerts: MobileAlert[]; generatedAt: string; isToday: boolean };

/** Only a real calendar date, not in the future and at most a year back. Null otherwise. */
export function mobileDashboardDate(raw: unknown, now = moment().tz(TZ)): string | null {
  const today = now.format('YYYY-MM-DD');
  if (raw == null || raw === '') return today;
  const s = String(raw);
  const m = moment.tz(s, 'YYYY-MM-DD', true, TZ);
  if (!m.isValid() || s > today || m.isBefore(now.clone().subtract(366, 'days'), 'day')) return null;
  return s;
}

/** Net Promoter Score from 0–10 answers: % promoters (9–10) − % detractors (0–6). Null with no answers. */
export function npsOf(scores: number[]): { nps: number | null; promoters: number; detractors: number } {
  const promoters = scores.filter((s) => s >= 9).length;
  const detractors = scores.filter((s) => s <= 6).length;
  return { nps: scores.length ? Math.round(((promoters - detractors) / scores.length) * 100) : null, promoters, detractors };
}

/** New = first visit (patientType New, not a follow-up); follow-up = marked follow-up; revisit = everyone else. */
export function opdMixOf(rows: { patientType: string | null; type: string | null; isfollowup: boolean | null }[]) {
  let newPatients = 0;
  let followUps = 0;
  for (const r of rows) {
    if (r.isfollowup || r.type === 'followUp') followUps++;
    else if (r.patientType === 'New') newPatients++;
  }
  return { newPatients, followUps, revisits: rows.length - newPatients - followUps };
}

/** Wards fullest first; skips wards with no beds. */
export function wardOccupancy(wards: { id: string; wardName: string }[], beds: { wardId: string; status: string }[]) {
  const per = new Map<string, { occupied: number; total: number }>();
  for (const b of beds) {
    const w = per.get(b.wardId) ?? { occupied: 0, total: 0 };
    w.total++;
    if (b.status === 'occupied') w.occupied++;
    per.set(b.wardId, w);
  }
  return wards
    .map((w) => ({ name: w.wardName, ...(per.get(w.id) ?? { occupied: 0, total: 0 }) }))
    .filter((w) => w.total > 0)
    .map((w) => ({ ...w, percent: Math.round((w.occupied / w.total) * 100) }))
    .sort((a, b) => b.percent - a.percent || b.occupied - a.occupied);
}

export async function buildMobileExtras(date: string, clock: DayClock, isToday: boolean, now = new Date()): Promise<MobileExtras> {
  const dayStart = clock.start(date);
  const dayEnd = clock.end(date);
  const from30 = clock.daysAgo(29);

  const [visits, erOpen, surveys, stays, wards, beds, overdueComplaints, seriousIncidents] = await Promise.all([
    prisma.appointment.findMany({ where: { date, NOT: { status: 'cancelled' } }, select: { patientType: true, type: true, isfollowup: true } }),
    isToday
      ? prisma.emergency.findMany({ where: { status: { in: OPEN_ER }, createdAt: { gte: new Date(now.getTime() - 24 * 3600_000) } }, select: { triageCategory: true } })
      : prisma.emergency.findMany({ where: { createdAt: { gte: dayStart, lte: dayEnd } }, select: { triageCategory: true } }),
    prisma.feedbackSurvey.findMany({ where: { npsScore: { not: null }, respondedAt: { gte: clock.start(from30), lte: dayEnd } }, select: { npsScore: true } }),
    prisma.ipdAdmission.findMany({
      where: { discharge: { dischargeDate: { gte: clock.start(from30), lte: dayEnd } } },
      select: { admissionDate: true, discharge: { select: { dischargeDate: true } } },
    }),
    prisma.ipdWard.findMany({ select: { id: true, wardName: true } }),
    prisma.ipdBed.findMany({ select: { wardId: true, status: true } }),
    prisma.complaint.count({ where: { status: { in: ['open', 'acknowledged', 'escalated'] }, slaDueAt: { lt: now } } }),
    prisma.incident.count({
      where: {
        status: { notIn: ['closed', 'cancelled'] },
        OR: [{ severityFinal: { in: ['major', 'sentinel'] } }, { severityFinal: null, severity: { in: ['major', 'sentinel'] } }],
      },
    }),
  ]);

  const days = stays
    .filter((s) => s.discharge?.dischargeDate)
    .map((s) => Math.max(0, (s.discharge!.dischargeDate!.getTime() - s.admissionDate.getTime()) / 86400_000));
  const wardRows = wardOccupancy(wards, beds);
  const full = wardRows.filter((w) => w.percent >= FULL_WARD_PERCENT);

  const extraAlerts: MobileAlert[] = [];
  if (overdueComplaints) extraAlerts.push({ type: 'complaints-overdue', severity: 'high', title: 'Complaints past deadline', message: `${overdueComplaints} complaint${overdueComplaints === 1 ? '' : 's'} not resolved in time`, count: overdueComplaints });
  if (seriousIncidents) extraAlerts.push({ type: 'incidents-serious', severity: 'high', title: 'Serious incidents open', message: `${seriousIncidents} major or sentinel incident${seriousIncidents === 1 ? '' : 's'} not closed`, count: seriousIncidents });
  if (full.length) extraAlerts.push({ type: 'wards-full', severity: 'medium', title: `Wards ${FULL_WARD_PERCENT}% full or more`, message: full.slice(0, 4).map((w) => `${w.name} ${w.occupied}/${w.total}`).join(' · ') + (full.length > 4 ? ` · +${full.length - 4} more` : ''), count: full.length });

  return {
    opdMix: opdMixOf(visits),
    erNow: { total: erOpen.length, red: erOpen.filter((e) => (e.triageCategory || '').toLowerCase() === 'red').length, window: isToday ? 'last24h' : 'that-day' },
    feedback: { ...npsOf(surveys.map((s) => s.npsScore as number)), responses: surveys.length },
    lengthOfStay: { averageDays: days.length ? Math.round((days.reduce((a, b) => a + b, 0) / days.length) * 10) / 10 : null, discharges: days.length },
    wards: wardRows.slice(0, 6),
    extraAlerts,
  };
}

export function trimForMobile(s: ManagementSummary, x: MobileExtras, today: string): MobileManagementSummary {
  const severityRank = { high: 0, medium: 1, low: 2 } as const;
  return {
    date: s.date,
    footfallToday: s.footfallToday,
    bedOccupancy: s.bedOccupancy,
    discharges: s.discharges,
    otUtilization: s.otUtilization,
    doctorLeaderboard: s.doctorLeaderboard,
    footfallTrend30d: s.footfallTrend30d,
    admissionsVsDischarges30d: s.admissionsVsDischarges30d,
    opdMix: x.opdMix,
    erNow: x.erNow,
    feedback: x.feedback,
    lengthOfStay: x.lengthOfStay,
    wards: x.wards,
    // Management's items only; web links dropped (the app has no screen for them).
    alerts: [
      ...s.alerts.filter((a) => !IT_ALERTS.has(a.type)).map(({ type, severity, title, message, count }) => ({ type, severity, title, message, count })),
      ...x.extraAlerts,
    ].sort((a, b) => severityRank[a.severity] - severityRank[b.severity]),
    generatedAt: new Date().toISOString(),
    isToday: s.date === today,
  };
}

/** GET /api/dashboard/management/mobile?date=YYYY-MM-DD (default: today in IST). */
export const getManagementMobile = async (req: Request, res: Response): Promise<void> => {
  try {
    const now = moment().tz(TZ);
    const date = mobileDashboardDate(req.query.date, now);
    if (!date) {
      res.status(400).json({ error: 'Pick a date from the last year, not in the future (YYYY-MM-DD).' });
      return;
    }
    const hit = cache.get(date);
    if (hit && Date.now() - hit.at < CACHE_MS) {
      res.set('Cache-Control', 'private, no-store').json({ data: hit.data });
      return;
    }
    const today = now.format('YYYY-MM-DD');
    const clock = istClock(date);
    const [summary, extras] = await Promise.all([buildManagementSummary(date, clock), buildMobileExtras(date, clock, date === today)]);
    const data = trimForMobile(summary, extras, today);
    cache.set(date, { at: Date.now(), data });
    if (cache.size > 40) cache.delete(cache.keys().next().value as string);
    res.set('Cache-Control', 'private, no-store').json({ data });
  } catch (err) {
    console.error('[dashboard.management.mobile] error:', err);
    res.status(500).json({ error: 'Failed to load the dashboard' });
  }
};
