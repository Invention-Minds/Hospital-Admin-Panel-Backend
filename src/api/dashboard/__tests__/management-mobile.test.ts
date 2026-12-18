import moment from 'moment-timezone';
import { istClock } from '../management.controller';
import { mobileDashboardDate, npsOf, opdMixOf, trimForMobile, wardOccupancy, type MobileExtras } from '../management-mobile.controller';

jest.mock('../../../service/prisma-client', () => ({ __esModule: true, default: {} }));

describe('istClock', () => {
  const c = istClock('2026-12-17');

  it('counts a day from IST midnight to IST midnight', () => {
    expect(c.start('2026-12-17').toISOString()).toBe('2026-12-16T18:30:00.000Z');
    expect(c.end('2026-12-17').toISOString()).toBe('2026-12-17T18:29:59.999Z');
  });

  it('puts 01:00 IST on that IST date, not the UTC one', () => {
    expect(c.ymdOf(new Date('2026-12-16T19:30:00Z'))).toBe('2026-12-17');
  });

  it('anchors windows on the requested date', () => {
    expect(c.daysAgo(0)).toBe('2026-12-17');
    expect(c.daysAgo(29)).toBe('2026-11-18');
    expect(istClock('2026-12-01').daysAgo(1)).toBe('2026-11-30');
    expect(c.firstOfMonth()).toBe('2026-12-01');
  });
});

describe('mobileDashboardDate', () => {
  const now = moment.tz('2026-12-17 10:00', 'Asia/Kolkata');

  it('defaults to today in IST', () => {
    expect(mobileDashboardDate(undefined, now)).toBe('2026-12-17');
    expect(mobileDashboardDate('', now)).toBe('2026-12-17');
    // 00:30 IST is still "yesterday" in UTC — IST wins.
    expect(mobileDashboardDate(undefined, moment.tz('2026-12-18 00:30', 'Asia/Kolkata'))).toBe('2026-12-18');
  });

  it('accepts past dates within a year', () => {
    expect(mobileDashboardDate('2026-12-16', now)).toBe('2026-12-16');
    expect(mobileDashboardDate('2026-01-01', now)).toBe('2026-01-01');
  });

  it('rejects the future, very old dates and junk', () => {
    expect(mobileDashboardDate('2026-12-18', now)).toBeNull();
    expect(mobileDashboardDate('2025-11-01', now)).toBeNull();
    expect(mobileDashboardDate('2026-02-30', now)).toBeNull();
    expect(mobileDashboardDate('17-12-2026', now)).toBeNull();
    expect(mobileDashboardDate("2026-12-17' OR 1=1", now)).toBeNull();
  });
});

describe('trimForMobile', () => {
  const full = {
    date: '2026-12-17',
    footfallToday: { total: 3, opd: 2, ipd: 1, er: 0, dayCare: 0 },
    bedOccupancy: { total: 10, occupied: 5, percent: 50 },
    revenue: { today: 0, mtd: 0 },
    departmentRevenueMix: [],
    discharges: { completed: 1, pending: 0 },
    otUtilization: { scheduledCases: 0, plannedMinutes: 0, actualMinutes: 0, utilizationPercent: null },
    activeEmergencies: { total: 9, red: 1 },
    footfallTrend30d: [],
    doctorLeaderboard: [],
    flowFunnel: [{ stage: 'Walk-in', value: 2 }],
    alerts: [
      { type: 'hmis-dead', severity: 'high' as const, title: 'HMIS sync failures', message: '52', count: 52, link: '/hmis-sync' },
      { type: 'mlc', severity: 'medium' as const, title: 'Open MLC cases', message: '1 open', count: 1, link: '/mlc' },
    ],
    admissionsVsDischarges30d: [],
    losDistribution: [],
    hospitalDemographics: { gender: [], ageBands: [] },
    revenueTrend30d: [],
    erTriageToday: [],
  };
  const extras: MobileExtras = {
    opdMix: { newPatients: 1, followUps: 1, revisits: 0 },
    erNow: { total: 2, red: 0, window: 'last24h' },
    feedback: { nps: 50, responses: 2, promoters: 1, detractors: 0 },
    lengthOfStay: { averageDays: 3.5, discharges: 2 },
    wards: [],
    extraAlerts: [{ type: 'complaints-overdue', severity: 'high', title: 'Complaints past deadline', message: '1', count: 1 }],
  };

  it('keeps management items, drops IT alerts, web links and unused fields', () => {
    const t = trimForMobile(full, extras, '2026-12-17') as unknown as Record<string, any>;
    expect(t.footfallToday).toEqual(full.footfallToday);
    expect(t).not.toHaveProperty('collections');
    expect(t).not.toHaveProperty('revenue');
    expect(t.erNow.total).toBe(2); // the 24 h count, not the stale 9
    expect(t.revenue).toBeUndefined();
    expect(t.activeEmergencies).toBeUndefined();
    expect(t.flowFunnel).toBeUndefined();
    expect(t.alerts.map((a: { type: string }) => a.type)).toEqual(['complaints-overdue', 'mlc']); // high first, no HMIS
    expect(t.alerts.every((a: object) => !('link' in a))).toBe(true);
    expect(t.isToday).toBe(true);
    expect(trimForMobile(full, extras, '2026-12-18').isToday).toBe(false);
  });
});

describe('management helpers', () => {
  it('NPS = % promoters − % detractors', () => {
    expect(npsOf([10, 9, 8, 3])).toEqual({ nps: 25, promoters: 2, detractors: 1 });
    expect(npsOf([]).nps).toBeNull();
    expect(npsOf([0, 6]).nps).toBe(-100);
  });

  it('splits OPD into new, follow-up and revisit', () => {
    expect(
      opdMixOf([
        { patientType: 'New', type: null, isfollowup: false },
        { patientType: 'New', type: 'followUp', isfollowup: null },
        { patientType: 'Old', type: null, isfollowup: true },
        { patientType: 'Old', type: null, isfollowup: false },
        { patientType: null, type: null, isfollowup: null },
      ]),
    ).toEqual({ newPatients: 1, followUps: 2, revisits: 2 });
  });

  it('ranks wards fullest first and skips wards without beds', () => {
    const rows = wardOccupancy(
      [{ id: 'a', wardName: 'General' }, { id: 'b', wardName: 'ICU' }, { id: 'c', wardName: 'Empty' }],
      [{ wardId: 'a', status: 'occupied' }, { wardId: 'a', status: 'available' }, { wardId: 'b', status: 'occupied' }, { wardId: 'b', status: 'occupied' }],
    );
    expect(rows).toEqual([
      { name: 'ICU', occupied: 2, total: 2, percent: 100 },
      { name: 'General', occupied: 1, total: 2, percent: 50 },
    ]);
  });
});
