// In-memory fake of the Prisma calls the research-case sync makes.
type Row = Record<string, any>;
const db: { assessments: Row[]; admissions: Row[]; appts: Row[]; cases: Row[]; doctor: Row | null } = {
  assessments: [], admissions: [], appts: [], cases: [], doctor: null,
};
let seq = 0;

const encounters = () => db.cases.flatMap((c) => c.encounters.map((e: Row) => ({ ...e, caseId: c.id })));

function applyUpdate(c: Row, data: Row) {
  for (const [k, v] of Object.entries(data)) {
    if (k === 'encounters') {
      const e = v.create;
      if (encounters().some((x) => x.sourceType === e.sourceType && x.sourceId === e.sourceId)) {
        const { Prisma } = jest.requireActual('@prisma/client');
        throw new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' });
      }
      c.encounters.push(e);
    } else if (v && typeof v === 'object' && 'increment' in v) c[k] += v.increment;
    else if (v !== undefined) c[k] = v;
  }
}

jest.mock('../prisma-client', () => ({
  __esModule: true,
  default: {
    doctor: { findUnique: async () => db.doctor },
    oPDAssessment: { findMany: async () => db.assessments },
    ipdAdmission: { findMany: async () => db.admissions },
    appointment: { findMany: async () => db.appts },
    patient: { findUnique: async () => null },
    ipdDischarge: { findUnique: async () => null },
    researchCaseEncounter: { findMany: async () => encounters() },
    researchCase: {
      findMany: async ({ where }: any) =>
        db.cases
          .filter((c) => c.doctorId === where.doctorId && c.status === where.status && (!('nextDueAt' in where) || c.nextDueAt === where.nextDueAt))
          .map((c) => ({ ...c, encounters: c.encounters.filter((e: Row) => e.sourceType === 'IPD') })),
      create: async ({ data }: any) => {
        const c: Row = { id: `c${++seq}`, status: 'ONGOING', visitCount: 1, outcome: null, closeReason: null, encounters: [] };
        applyUpdate(c, data);
        db.cases.push(c);
        return c;
      },
      update: async ({ where, data }: any) => {
        const c = db.cases.find((x) => x.id === where.id)!;
        applyUpdate(c, data);
        return c;
      },
      updateMany: async ({ where, data }: any) => {
        const hit = db.cases.filter((c) => c.doctorId === where.doctorId && c.status === 'ONGOING' && c.nextDueAt && c.nextDueAt < where.nextDueAt.lt);
        hit.forEach((c) => Object.assign(c, data));
        return { count: hit.length };
      },
    },
  },
}));

import { followUpDays, ageBand, syncResearchCasesForDoctor } from '../research-case-sync';

const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date('2026-10-01T05:00:00Z');
const at = (d: number) => new Date(T0.getTime() + d * DAY);
const visit = (id: number, day: number, followUp: string | null, prn = 1001) => {
  db.appts.push({ id: id + 5000, prnNumber: prn });
  db.assessments.push({ id, appointmentId: id + 5000, uhId: String(prn), age: '45', gender: 'Male', department: 'General Medicine', treatmentPlan: 'Diagnosis: Pneumonia\n\nAmoxicillin', followUp, createdAt: at(day) });
};

beforeEach(() => {
  db.assessments = []; db.admissions = []; db.appts = []; db.cases = []; seq = 0;
  db.doctor = { id: 7, isResearchDoctor: true, researchEnabledAt: T0, departmentName: 'General Medicine' };
});

describe('followUpDays', () => {
  it.each([
    ['5 days', 5], ['1 week', 7], ['2 weeks', 14], ['1 month', 30], ['3 months', 90], ['review after 10 d', 10],
    ['next week', 7], ['when needed review', 14],
  ])('%s → %d', (t, d) => expect(followUpDays(t)).toBe(d));
  it.each([null, '', '  ', 'No', 'nil', 'SOS', '-'])('%p → no follow-up', (t) => expect(followUpDays(t as any)).toBeNull());
});

describe('ageBand', () => {
  it('buckets ages', () => {
    expect(ageBand('45')).toBe('40-49');
    expect(ageBand(85)).toBe('80+');
    expect(ageBand('0')).toBe('<1');
    expect(ageBand('abc')).toBeNull();
  });
});

describe('syncResearchCasesForDoctor', () => {
  it('builds cases for every doctor, not only research doctors', async () => {
    db.doctor = { id: 7, departmentName: 'Orthopaedics' };
    visit(1, 0, '1 week');
    expect((await syncResearchCasesForDoctor(7, at(1))).created).toBe(1);
  });

  it('skips a single visit with no follow-up advised', async () => {
    visit(1, 0, null);
    await syncResearchCasesForDoctor(7, at(30));
    expect(db.cases).toHaveLength(0);
  });

  it('starts a case on follow-up advice and closes it when the follow-up visit advises none', async () => {
    visit(1, 0, '1 week');
    visit(2, 7, null);
    await syncResearchCasesForDoctor(7, at(8));
    expect(db.cases).toHaveLength(1);
    expect(db.cases[0]).toMatchObject({ status: 'READY', closeReason: 'NO_FURTHER_FOLLOWUP', visitCount: 2, ageBand: '40-49', diagnosisText: 'Pneumonia' });
  });

  it('keeps the case ongoing while follow-ups keep being advised', async () => {
    visit(1, 0, '1 week');
    visit(2, 7, '2 weeks');
    await syncResearchCasesForDoctor(7, at(8));
    expect(db.cases[0].status).toBe('ONGOING');
    expect(db.cases[0].nextDueAt).toEqual(at(21));
  });

  it('closes as lost to follow-up after the due date + grace', async () => {
    visit(1, 0, '5 days');
    await syncResearchCasesForDoctor(7, at(10));
    expect(db.cases[0].status).toBe('ONGOING'); // day 10 < 5 + 7
    await syncResearchCasesForDoctor(7, at(13));
    expect(db.cases[0]).toMatchObject({ status: 'READY', closeReason: 'FOLLOWUP_MISSED', outcome: 'LOST_TO_FOLLOWUP' });
  });

  it('does not attach a visit that comes long after the case lapsed', async () => {
    visit(1, 0, '1 week');
    visit(2, 60, '1 week');
    await syncResearchCasesForDoctor(7, at(61));
    expect(db.cases).toHaveLength(2);
    expect(db.cases[0]).toMatchObject({ status: 'READY', outcome: 'LOST_TO_FOLLOWUP', visitCount: 1 });
    expect(db.cases[1]).toMatchObject({ status: 'ONGOING', visitCount: 1 });
  });

  it('is idempotent across runs', async () => {
    visit(1, 0, '1 week');
    await syncResearchCasesForDoctor(7, at(1));
    visit(2, 6, null);
    await syncResearchCasesForDoctor(7, at(7));
    await syncResearchCasesForDoctor(7, at(7));
    expect(db.cases).toHaveLength(1);
    expect(db.cases[0]).toMatchObject({ status: 'READY', visitCount: 2 });
    expect(db.cases[0].encounters).toHaveLength(2);
  });

  it('keeps patients apart', async () => {
    visit(1, 0, '1 week', 1001);
    visit(2, 1, '1 week', 2002);
    visit(3, 7, null, 1001);
    await syncResearchCasesForDoctor(7, at(8));
    expect(db.cases.map((c) => [c.patientKey, c.status])).toEqual([['1001', 'READY'], ['2002', 'ONGOING']]);
  });

  it('joins an admission to the open OPD case and closes it at discharge without follow-up', async () => {
    visit(1, 0, '3 days');
    db.admissions.push({
      id: 'adm1', prn: '1001', admissionDate: at(2), diagnosis: 'Pneumonia', department: 'General Medicine',
      discharge: { dischargeDate: at(6), followUpDate: null, dischargeType: 'regular', finalDiagnosis: 'Lobar pneumonia' },
    });
    await syncResearchCasesForDoctor(7, at(7));
    expect(db.cases).toHaveLength(1);
    expect(db.cases[0]).toMatchObject({ status: 'READY', closeReason: 'DISCHARGED', outcome: 'DISCHARGED', visitCount: 2, diagnosisText: 'Lobar pneumonia' });
  });

  it('waits for the discharge follow-up date when one is given', async () => {
    db.admissions.push({
      id: 'adm1', prn: '1001', admissionDate: at(0), diagnosis: 'Dengue', department: 'General Medicine',
      discharge: { dischargeDate: at(4), followUpDate: at(11), dischargeType: 'regular', finalDiagnosis: 'Dengue fever' },
    });
    await syncResearchCasesForDoctor(7, at(5));
    expect(db.cases[0]).toMatchObject({ status: 'ONGOING', nextDueAt: at(11) });
    visit(9, 11, null);
    await syncResearchCasesForDoctor(7, at(12));
    expect(db.cases[0]).toMatchObject({ status: 'READY', closeReason: 'NO_FURTHER_FOLLOWUP', visitCount: 2 });
  });
});
