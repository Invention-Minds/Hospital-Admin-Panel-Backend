/**
 * Editing a saved prescription (PUT /api/prescription/:prescriptionId) and the
 * end of the automatic prescription WhatsApp.
 *   - only the prescribing doctor, only on the day it was written
 *   - drug rows replaced, before/after audited, HMIS step re-run as "updated"
 *   - no WhatsApp on create or edit
 */

import type { Request, Response } from 'express';

const tx = {
  tablet: { deleteMany: jest.fn() },
  prescription: { update: jest.fn() },
};
const prismaMock = {
  prescription: { findUnique: jest.fn(), findFirst: jest.fn(), create: jest.fn() },
  doctor: { findFirst: jest.fn() },
  $transaction: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)),
};
jest.mock('../../../service/prisma-client', () => ({ __esModule: true, default: prismaMock }));

const syncPrescriptionToHmis = jest.fn().mockResolvedValue(undefined);
jest.mock('../prescription-sync', () => ({ syncPrescriptionToHmis: (...a: unknown[]) => syncPrescriptionToHmis(...a) }));
jest.mock('../../../service/payment-gate', () => ({ checkPaymentGate: jest.fn().mockResolvedValue({ ok: true }) }));
const auditLog = jest.fn().mockResolvedValue(undefined);
jest.mock('../../../service/app-audit', () => ({ auditLog: (...a: unknown[]) => auditLog(...a) }));
const pushPrescriptionReady = jest.fn().mockResolvedValue(undefined);
jest.mock('../../../service/record-push.service', () => ({ pushPrescriptionReady: (...a: unknown[]) => pushPrescriptionReady(...a) }));

import moment from 'moment-timezone';
import { createPrescription, updatePrescription } from '../prescription.controller';

const TODAY = moment().tz('Asia/Kolkata').format('YYYY-MM-DD');
const ROWS = [{ genericName: 'Paracetamol', brandName: 'Dolo 650', frequency: '1-0-1', duration: '3 days', instructions: 'After food', quantity: 6, quantityUnit: 'nos' }];
const EXISTING = {
  id: 5, prescriptionId: 'JMRH-RX-005', prn: '90000', prescribedBy: 'Dr. Nikhil Hegde', prescribedById: '501',
  prescribedDate: TODAY, tablets: [{ id: 1, genericName: 'Ibuprofen', brandName: 'Brufen', frequency: '1-1-1', duration: '5 days', instructions: '', quantity: 15, quantityUnit: null }],
};

const run = async (handler: (req: Request, res: Response) => Promise<void>, opts: { body?: any; params?: any; user?: any }) => {
  const res: any = {};
  res.status = jest.fn().mockImplementation((c: number) => { res.statusCode = c; return res; });
  res.json = jest.fn().mockImplementation((b: unknown) => { res.body = b; return res; });
  await handler({ body: opts.body ?? {}, params: opts.params ?? {}, user: opts.user ?? { id: 501, username: 'nikhil' } } as unknown as Request, res);
  await new Promise((r) => setImmediate(r)); // let the fire-and-forget HMIS call run
  return res as { statusCode: number; body: any };
};

beforeEach(() => {
  jest.clearAllMocks();
  prismaMock.prescription.findUnique.mockResolvedValue({ ...EXISTING });
  prismaMock.doctor.findFirst.mockResolvedValue({ id: 42, name: 'Nikhil Hegde' });
  tx.prescription.update.mockImplementation(({ data }: any) =>
    Promise.resolve({ ...EXISTING, tablets: data.tablets.create.map((t: any, i: number) => ({ id: 10 + i, ...t })) }));
});

describe('PUT /api/prescription/:prescriptionId', () => {
  it('the prescribing doctor can correct today\'s prescription', async () => {
    const res = await run(updatePrescription, { params: { prescriptionId: 'JMRH-RX-005' }, body: { tablets: ROWS } });
    expect(res.statusCode).toBe(200);
    expect(tx.tablet.deleteMany).toHaveBeenCalledWith({ where: { prescriptionId: 'JMRH-RX-005' } });
    expect(tx.prescription.update.mock.calls[0][0].data.tablets.create).toEqual([
      expect.objectContaining({ brandName: 'Dolo 650', quantity: 6, quantityUnit: 'nos' }),
    ]);
    expect(res.body.data.tablets[0].brandName).toBe('Dolo 650');
  });

  it('logs the before and after medicines', async () => {
    await run(updatePrescription, { params: { prescriptionId: 'JMRH-RX-005' }, body: { tablets: ROWS } });
    const entry = auditLog.mock.calls[0][1];
    expect(entry).toMatchObject({ module: 'prescription', action: 'UPDATE', entityId: 5 });
    expect(entry.payload.before[0].brandName).toBe('Brufen');
    expect(entry.payload.after[0].brandName).toBe('Dolo 650');
  });

  it('re-runs the HMIS step as an update and sends no WhatsApp', async () => {
    await run(updatePrescription, { params: { prescriptionId: 'JMRH-RX-005' }, body: { tablets: ROWS } });
    expect(syncPrescriptionToHmis).toHaveBeenCalledWith(expect.objectContaining({ prescriptionId: 'JMRH-RX-005' }), 'prescription_updated');
    expect(pushPrescriptionReady).not.toHaveBeenCalled();
  });

  it('matches the prescriber by name when the stored id is a user id (mobile / OPD form)', async () => {
    prismaMock.prescription.findUnique.mockResolvedValue({ ...EXISTING, prescribedById: 'someone-else' });
    const res = await run(updatePrescription, { params: { prescriptionId: 'JMRH-RX-005' }, body: { tablets: ROWS }, user: { id: 900 } });
    expect(res.statusCode).toBe(200);
  });

  it('another doctor gets 403', async () => {
    prismaMock.doctor.findFirst.mockResolvedValue({ id: 77, name: 'Apoorva M' });
    const res = await run(updatePrescription, { params: { prescriptionId: 'JMRH-RX-005' }, body: { tablets: ROWS }, user: { id: 777 } });
    expect(res.statusCode).toBe(403);
    expect(tx.tablet.deleteMany).not.toHaveBeenCalled();
  });

  it('a non-doctor user (no Doctor row, different id) gets 403', async () => {
    prismaMock.doctor.findFirst.mockResolvedValue(null);
    const res = await run(updatePrescription, { params: { prescriptionId: 'JMRH-RX-005' }, body: { tablets: ROWS }, user: { id: 3 } });
    expect(res.statusCode).toBe(403);
  });

  it('an older prescription cannot be edited', async () => {
    prismaMock.prescription.findUnique.mockResolvedValue({ ...EXISTING, prescribedDate: '2026-01-01' });
    const res = await run(updatePrescription, { params: { prescriptionId: 'JMRH-RX-005' }, body: { tablets: ROWS } });
    expect(res.statusCode).toBe(403);
    expect(res.body.message).toMatch(/today/);
    expect(tx.tablet.deleteMany).not.toHaveBeenCalled();
  });

  it('400 with no medicines, 404 for an unknown prescription', async () => {
    expect((await run(updatePrescription, { params: { prescriptionId: 'JMRH-RX-005' }, body: { tablets: [{ genericName: ' ', brandName: '' }] } })).statusCode).toBe(400);
    prismaMock.prescription.findUnique.mockResolvedValue(null);
    expect((await run(updatePrescription, { params: { prescriptionId: 'NOPE' }, body: { tablets: ROWS } })).statusCode).toBe(404);
  });
});

describe('POST /api/prescription', () => {
  it('no longer sends the prescription on WhatsApp automatically', async () => {
    prismaMock.prescription.findFirst.mockResolvedValue({ id: 6 });
    prismaMock.prescription.create.mockImplementation(({ data }: any) => Promise.resolve({ id: 7, ...data, tablets: data.tablets.create }));
    const res = await run(createPrescription, {
      body: { prescribedBy: 'Dr. Nikhil Hegde', prn: '90000', patientName: 'testing', prescribedDate: TODAY, prescribedById: '501', tablets: ROWS },
    });
    expect(res.statusCode).toBe(201);
    expect(pushPrescriptionReady).not.toHaveBeenCalled();
    expect(syncPrescriptionToHmis).toHaveBeenCalled();
  });
});
