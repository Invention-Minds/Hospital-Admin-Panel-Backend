const db: any = {
  appointment: { findMany: jest.fn() },
  ipdAdmission: { findMany: jest.fn() },
  emergency: { findMany: jest.fn() },
  dayCareSession: { findMany: jest.fn() },
  ipdWard: { findMany: jest.fn() },
  ipdBed: { findMany: jest.fn() },
  ipdDischarge: { findMany: jest.fn() },
  otSchedule: { findMany: jest.fn() },
  patientDetails: { findMany: jest.fn() },
};
jest.mock('../../../service/prisma-client', () => ({ __esModule: true, default: db }));
jest.mock('../../../service/app-audit', () => ({ auditLog: jest.fn() }));

import { buildDetails, isDetailMetric, MAX_ROWS } from '../management-details.controller';
import { dashboardDate } from '../management.controller';
import moment from 'moment-timezone';

beforeEach(() => {
  for (const m of Object.values(db)) for (const fn of Object.values(m as any)) (fn as jest.Mock).mockReset().mockResolvedValue([]);
});

describe('isDetailMetric', () => {
  it('accepts the five tiles only', () => {
    for (const m of ['footfall', 'beds', 'discharges', 'ot', 'er']) expect(isDetailMetric(m)).toBe(true);
    for (const m of ['revenue', '', undefined, 'FOOTFALL']) expect(isDetailMetric(m)).toBe(false);
  });
});

describe('dashboardDate', () => {
  const now = moment.tz('2026-12-19 10:00', 'Asia/Kolkata');
  it('defaults to today and refuses future, junk and very old dates', () => {
    expect(dashboardDate('', now)).toBe('2026-12-19');
    expect(dashboardDate('2026-12-18', now)).toBe('2026-12-18');
    expect(dashboardDate('2026-12-20', now)).toBeNull();
    expect(dashboardDate('2026-02-30', now)).toBeNull();
    expect(dashboardDate('2025-12-01', now)).toBeNull();
  });
});

describe('buildDetails', () => {
  it('footfall merges OPD, IPD, ER and day care, with IPD names from the PRN', async () => {
    db.appointment.findMany.mockResolvedValue([{ time: '09:00 AM', patientName: 'A', prnNumber: 1, department: 'Cardio', doctorName: 'X', status: 'completed' }]);
    db.ipdAdmission.findMany.mockResolvedValue([{ admissionDate: new Date(), admissionTime: '10:00', prn: '22', department: 'Med', admittingDoctor: 'Y', status: 'admitted' }]);
    db.emergency.findMany.mockResolvedValue([{ createdAt: new Date(), patientName: 'C', patientPrn: null, triageCategory: 'red', status: 'arrived' }]);
    db.patientDetails.findMany.mockResolvedValue([{ prn: 22, name: 'B' }]);
    const r = await buildDetails('footfall', '2026-12-19');
    expect(r.rows.map((x) => [x.type, x.patient])).toEqual([['OPD', 'A'], ['IPD', 'B'], ['ER', 'C']]);
    expect(r.total).toBe(3);
    expect(r.asOfNow).toBe(false);
    const where = db.ipdAdmission.findMany.mock.calls[0][0].where.admissionDate;
    expect(where.gte.toISOString()).toBe('2026-12-18T18:30:00.000Z');
  });

  it('beds lists occupied beds with the current admission and ward occupancy', async () => {
    db.ipdWard.findMany.mockResolvedValue([{ id: 'w1', wardName: 'Ward 1' }]);
    db.ipdBed.findMany.mockResolvedValue([
      { id: 'b1', bedNumber: '2', wardId: 'w1', status: 'occupied' },
      { id: 'b2', bedNumber: '1', wardId: 'w1', status: 'vacant' },
    ]);
    db.ipdAdmission.findMany.mockResolvedValue([{ bedId: 'b1', prn: '7', admissionDate: new Date('2026-12-10T05:00:00Z'), admittingDoctor: 'Z', department: 'Ortho' }]);
    db.patientDetails.findMany.mockResolvedValue([{ prn: 7, name: 'D' }]);
    const r = await buildDetails('beds', '2026-12-19');
    expect(r.asOfNow).toBe(true);
    expect(r.rows).toEqual([{ ward: 'Ward 1', bed: '2', patient: 'D', prn: '7', admitted: '2026-12-10', doctor: 'Z', department: 'Ortho' }]);
    expect(r.wards).toEqual([{ ward: 'Ward 1', occupied: 1, total: 2, percent: 50 }]);
  });

  it('discharges marks the summary signed or pending, like the tile', async () => {
    const adm = { prn: '1', admittingDoctor: 'Q', department: 'Med', ward: { wardName: 'W' }, bed: { bedNumber: '3' } };
    db.ipdDischarge.findMany.mockResolvedValue([
      { dischargeDate: new Date(), dischargeTime: '11:00', dischargeType: 'normal', summaryStatus: 'SIGNED', admission: adm },
      { dischargeDate: new Date(), dischargeTime: '12:00', dischargeType: 'normal', summaryStatus: 'DRAFT', admission: adm },
    ]);
    const r = await buildDetails('discharges', '2026-12-19');
    expect(r.rows.map((x) => x.summary)).toEqual(['Signed', 'Pending']);
    expect(r.rows[0].ward).toBe('W · 3');
  });

  it('ot skips cancelled cases and gives planned and actual minutes', async () => {
    db.otSchedule.findMany.mockResolvedValue([
      { plannedStart: new Date('2026-12-19T04:00:00Z'), plannedEnd: new Date('2026-12-19T05:30:00Z'), actualStart: new Date('2026-12-19T04:10:00Z'), actualEnd: new Date('2026-12-19T05:20:00Z'), patientName: 'E', prn: '9', procedureName: 'Lap chole', surgeonName: 'S', status: 'COMPLETED', otRoom: { name: 'OT 1' } },
    ]);
    const r = await buildDetails('ot', '2026-12-19');
    expect(db.otSchedule.findMany.mock.calls[0][0].where.status).toEqual({ not: 'CANCELLED' });
    expect(r.rows[0]).toMatchObject({ room: 'OT 1', planned: 90, actual: 70 });
  });

  it('er lists cases still open from the last 24 hours, as the tile counts', async () => {
    const before = Date.now();
    const r = await buildDetails('er', '2026-12-01');
    const where = db.emergency.findMany.mock.calls[0][0].where;
    expect(where.status).toEqual({ in: ['arrived', 'stabilized'] });
    expect(Math.abs(where.createdAt.gte.getTime() - (before - 24 * 3600_000))).toBeLessThan(5000);
    expect(r.asOfNow).toBe(true);
  });

  it(`caps the list at ${MAX_ROWS} rows and says so`, async () => {
    db.appointment.findMany.mockResolvedValue(Array.from({ length: MAX_ROWS + 5 }, (_, i) => ({ time: '', patientName: `P${i}`, prnNumber: i, department: '', doctorName: '', status: 'pending' })));
    const r = await buildDetails('footfall', '2026-12-19');
    expect(r.rows).toHaveLength(MAX_ROWS);
    expect(r.total).toBe(MAX_ROWS + 5);
    expect(r.truncated).toBe(true);
  });
});
