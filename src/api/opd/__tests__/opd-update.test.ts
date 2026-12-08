/**
 * PUT /api/opd/:id — editing a saved OPD note. The form sends its own field
 * names (patientName, uhid, dietType, …); update used to pass them straight to
 * Prisma, which rejected them, so every edit failed with a 500. Update now
 * uses the same name mapping as create.
 */

import type { Request, Response } from 'express';

const update = jest.fn();
const create = jest.fn();
const findUnique = jest.fn();

jest.mock('../../../service/prisma-client', () => ({
  __esModule: true,
  default: { oPDAssessment: { update, create, findUnique } },
}));
jest.mock('../../conversion/opd-to-ipd', () => ({ convertOpdToIpd: jest.fn() }));
jest.mock('../../conversion/opd-refer-for-admission', () => ({ proposeFromOpd: jest.fn() }));
jest.mock('../../../middleware/audit-guard', () => ({ getClinicalActor: jest.fn().mockReturnValue(35) }));
jest.mock('../../../service/app-audit', () => ({ auditLog: jest.fn() }));
jest.mock('../../note-template/note-template.controller', () => ({
  snapshotTemplateFields: jest.fn().mockResolvedValue([{ key: 'f1' }]),
}));
jest.mock('../../../service/opd-assessment-ai', () => ({ generateTemplatedOpdDraft: jest.fn() }));
jest.mock('../../incident/rule-catalogue', () => ({ raiseByRule: jest.fn().mockResolvedValue(undefined) }));

import { updateOpdAssessment, createOpdAssessment } from '../opd.controller';

// What the OPD form sends when editing a saved note (loadAssessment's shape).
const formBody = {
  id: 12,
  patientName: 'Test Patient', age: 45, gender: 'Male', uhid: 'UH1',
  consultant: 'Dr. Sujendra', department: 'Ortho', date: '2026-11-23', assessmentTime: '10:00',
  height: '170', weight: '70', hr: '80', rr: '16', pulse: '80', bp: '120/80', temp: '98', spo2: '99',
  dietType: 'Normal', enteralFeed: '', npo: false, allergies: 'None', painScore: '2',
  otherScreening: true, counsellingImplants: false,
  history: 'h', examination: 'e', diagnosis: 'd', investigation: 'i', treatmentPlan: 't',
  staffName: 's', staffEmpId: 'E1', doctorName: 'Dr. Sujendra', kmcNo: 'K1',
  appointmentId: 999, createdBy: 1, createdAt: '2020-01-01',
};

const run = async (handler: typeof updateOpdAssessment, body: Record<string, unknown>, params = { id: '12' }) => {
  const res: any = {};
  res.status = jest.fn().mockImplementation((c: number) => { res.statusCode = c; return res; });
  res.json = jest.fn().mockImplementation((b: unknown) => { res.body = b; return res; });
  await handler({ params, body, user: { id: 35 } } as unknown as Request, res as Response);
  return res as { statusCode: number; body: any };
};

beforeEach(() => {
  jest.clearAllMocks();
  update.mockImplementation(({ data }: any) => Promise.resolve({ id: 12, ...data }));
  create.mockImplementation(({ data }: any) => Promise.resolve({ id: 13, ...data }));
});

describe('PUT /api/opd/:id', () => {
  it('saves the edit with the form names mapped to the database columns', async () => {
    const res = await run(updateOpdAssessment, formBody);
    expect(res.statusCode).toBe(200);
    const { where, data } = update.mock.calls[0][0];
    expect(where).toEqual({ id: 12 });
    expect(data).toMatchObject({
      name: 'Test Patient', age: '45', uhId: 'UH1', oralDiet: 'Normal',
      screeningReq: true, implantCounsel: false, history: 'h', treatmentPlan: 'Diagnosis: d\n\nt',
      doctorName: 'Dr. Sujendra',
    });
  });

  it('never sends form-only or protected fields to the database', async () => {
    await run(updateOpdAssessment, formBody);
    const { data } = update.mock.calls[0][0];
    for (const key of ['id', 'patientName', 'uhid', 'dietType', 'otherScreening', 'counsellingImplants',
      'doctorSign', 'diagnosis', 'appointmentId', 'createdBy', 'createdAt']) {
      expect(data).not.toHaveProperty(key);
    }
  });

  it('leaves fields the form did not send untouched (undefined, not null)', async () => {
    await run(updateOpdAssessment, { history: 'only this' });
    const { data } = update.mock.calls[0][0];
    expect(data.history).toBe('only this');
    expect(data.name).toBeUndefined();
    expect(data.doctorSealSign).toBeUndefined();
  });

  it('re-snapshots the template when the note uses one', async () => {
    await run(updateOpdAssessment, { ...formBody, noteTemplateId: 'tpl1', templatedValueMap: { f1: 'x' } });
    const { data } = update.mock.calls[0][0];
    expect(data.noteTemplateId).toBe('tpl1');
    expect(JSON.parse(data.templatedValues as string)).toEqual({ _schema: [{ key: 'f1' }], _values: { f1: 'x' } });
    expect(data).not.toHaveProperty('templatedValueMap');
  });
});

describe('Diagnosis (stored as the first line of treatmentPlan, like the mobile app)', () => {
  it('create saves the diagnosis and returns it split out for the form', async () => {
    const res = await run(createOpdAssessment, { ...formBody, diagnosis: 'Viral fever', treatmentPlan: 'Dolo 650 TDS' }, {} as any);
    expect(create.mock.calls[0][0].data.treatmentPlan).toBe('Diagnosis: Viral fever\n\nDolo 650 TDS');
    expect(res.body).toMatchObject({ diagnosis: 'Viral fever', treatmentPlan: 'Dolo 650 TDS' });
  });

  it('a diagnosis with an empty plan is still saved', async () => {
    await run(createOpdAssessment, { ...formBody, diagnosis: 'URTI', treatmentPlan: '' }, {} as any);
    expect(create.mock.calls[0][0].data.treatmentPlan).toBe('Diagnosis: URTI');
  });

  it('no diagnosis leaves the plan as typed', async () => {
    await run(createOpdAssessment, { ...formBody, diagnosis: '', treatmentPlan: 'Rest' }, {} as any);
    expect(create.mock.calls[0][0].data.treatmentPlan).toBe('Rest');
  });

  it('update with only the diagnosis keeps the saved plan', async () => {
    findUnique.mockResolvedValue({ treatmentPlan: 'Diagnosis: Old\n\nKeep this plan' });
    await run(updateOpdAssessment, { diagnosis: 'New dx' });
    expect(update.mock.calls[0][0].data.treatmentPlan).toBe('Diagnosis: New dx\n\nKeep this plan');
  });

  it('update with only the plan keeps the saved diagnosis', async () => {
    findUnique.mockResolvedValue({ treatmentPlan: 'Diagnosis: Keep dx\n\nOld plan' });
    await run(updateOpdAssessment, { treatmentPlan: 'New plan' });
    expect(update.mock.calls[0][0].data.treatmentPlan).toBe('Diagnosis: Keep dx\n\nNew plan');
  });

  it('update without either leaves treatmentPlan untouched', async () => {
    await run(updateOpdAssessment, { history: 'x' });
    expect(update.mock.calls[0][0].data.treatmentPlan).toBeUndefined();
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('clearing the diagnosis removes the line', async () => {
    await run(updateOpdAssessment, { diagnosis: '', treatmentPlan: 'Plan only' });
    expect(update.mock.calls[0][0].data.treatmentPlan).toBe('Plan only');
  });

  it('a client still sending the combined text does not double the line', async () => {
    await run(updateOpdAssessment, { diagnosis: 'Dx', treatmentPlan: 'Diagnosis: Dx\n\nPlan' });
    expect(update.mock.calls[0][0].data.treatmentPlan).toBe('Diagnosis: Dx\n\nPlan');
  });

  it('a drawn plan (data:image) is stored unchanged', async () => {
    await run(updateOpdAssessment, { diagnosis: 'Dx', treatmentPlan: 'data:image/png;base64,AAA' });
    expect(update.mock.calls[0][0].data.treatmentPlan).toBe('data:image/png;base64,AAA');
  });
});

describe('POST /api/opd (unchanged behaviour)', () => {
  it('still maps the form names and stores appointment + creator', async () => {
    const res = await run(createOpdAssessment, { ...formBody, appointmentId: '125772' }, {} as any);
    expect(res.statusCode).toBe(200);
    const { data } = create.mock.calls[0][0];
    expect(data).toMatchObject({ name: 'Test Patient', age: '45', uhId: 'UH1', oralDiet: 'Normal', appointmentId: 125772, createdBy: 35 });
    expect(data).not.toHaveProperty('patientName');
  });
});
