const db: any = {
  user: { findUnique: jest.fn() },
  doctor: { findFirst: jest.fn(), findMany: jest.fn() },
  ipdAdmission: { findUnique: jest.fn() },
  emergency: { findUnique: jest.fn() },
  emergencyTreatment: { create: jest.fn(), update: jest.fn() },
  patientDetails: { findFirst: jest.fn() },
  nurseMedOrder: { create: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn(), findMany: jest.fn(), count: jest.fn() },
  notification: { create: jest.fn() },
  $transaction: jest.fn(async (fn: any) => fn(db)),
};
jest.mock('../../../service/prisma-client', () => ({ __esModule: true, default: db }));
jest.mock('../../../service/app-audit', () => ({ auditLog: jest.fn() }));
const createNewPrescription = jest.fn();
const discontinuePrescription = jest.fn();
jest.mock('../../ipd/ipd-prescription.controller', () => ({ createNewPrescription, discontinuePrescription }));
const getNurseAllowedWardIds = jest.fn();
jest.mock('../../_shared/nursing-roles', () => ({
  ...jest.requireActual('../../_shared/nursing-roles'),
  getNurseAllowedWardIds: (...a: any[]) => getNurseAllowedWardIds(...a),
}));

import { approveMany, approveOrder, canEnter, enterErOrder, enterIpdOrder, isOverdue, rejectOrder } from '../nurse-orders.controller';

const call = async (h: any, req: any) => {
  const out: any = { status: 200, body: null };
  const res: any = {
    status(c: number) { out.status = c; return res; },
    json(b: any) { out.body = b; return res; },
    set() { return res; },
  };
  await h({ user: { id: 7, username: 'nurse.anu' }, params: {}, body: {}, query: {}, ...req }, res);
  return out;
};

const NURSE = { id: 7, username: 'nurse.anu', role: 'sub_admin', subAdminType: 'Nurse' };
const DOCTOR = { id: 3, name: 'Dr. Rao', userId: 50 };

beforeEach(() => {
  jest.clearAllMocks();
  db.user.findUnique.mockResolvedValue(NURSE);
  db.doctor.findFirst.mockResolvedValue(DOCTOR);
  db.patientDetails.findFirst.mockResolvedValue({ name: 'Ravi' });
  db.nurseMedOrder.create.mockImplementation(async ({ data }: any) => ({ id: 'o1', status: 'pending', enteredAt: new Date(), ...data }));
  getNurseAllowedWardIds.mockResolvedValue(null);
});

describe('canEnter', () => {
  it('lets ward, ER and superintendent nurses enter; not doctors, admins or other staff', () => {
    for (const t of ['Nurse', 'IPD Nurse', 'ER Nurse', 'Nursing Superintendent']) expect(canEnter({ role: 'sub_admin', subAdminType: t })).toBe(true);
    expect(canEnter({ role: 'doctor', subAdminType: null })).toBe(false);
    expect(canEnter({ role: 'admin', subAdminType: 'Nurse' })).toBe(false);
    expect(canEnter({ role: 'sub_admin', subAdminType: 'Front Desk' })).toBe(false);
  });
});

describe('isOverdue', () => {
  it('flags pending orders older than 24 hours only', () => {
    const now = Date.now();
    expect(isOverdue('pending', new Date(now - 25 * 3600_000), now)).toBe(true);
    expect(isOverdue('pending', new Date(now - 23 * 3600_000), now)).toBe(false);
    expect(isOverdue('approved', new Date(now - 48 * 3600_000), now)).toBe(false);
  });
});

describe('enterIpdOrder', () => {
  const body = { doctorId: 3, genericName: 'Paracetamol', dose: '650 mg', frequency: 'SOS', duration: '1 day', route: 'oral' };
  beforeEach(() => db.ipdAdmission.findUnique.mockResolvedValue({ id: 'a1', prn: '101', wardId: 'w1', discharge: null }));

  it('refuses anyone who is not a nurse', async () => {
    db.user.findUnique.mockResolvedValue({ ...NURSE, role: 'doctor', subAdminType: null });
    expect((await call(enterIpdOrder, { params: { admissionId: 'a1' }, body })).status).toBe(403);
    expect(createNewPrescription).not.toHaveBeenCalled();
  });

  it('refuses a patient outside the nurse’s wards', async () => {
    getNurseAllowedWardIds.mockResolvedValue(['w2']);
    expect((await call(enterIpdOrder, { params: { admissionId: 'a1' }, body })).status).toBe(403);
  });

  it('needs the doctor and the medicine details', async () => {
    db.doctor.findFirst.mockResolvedValue(null);
    expect((await call(enterIpdOrder, { params: { admissionId: 'a1' }, body })).status).toBe(400);
    db.doctor.findFirst.mockResolvedValue(DOCTOR);
    expect((await call(enterIpdOrder, { params: { admissionId: 'a1' }, body: { ...body, dose: '' } })).status).toBe(400);
  });

  it('passes the prescription warnings (409) back unchanged and saves nothing', async () => {
    createNewPrescription.mockImplementation(async (_req: any, res: any) => res.status(409).json({ message: 'Stock warning' }));
    const r = await call(enterIpdOrder, { params: { admissionId: 'a1' }, body });
    expect(r.status).toBe(409);
    expect(db.nurseMedOrder.create).not.toHaveBeenCalled();
  });

  it('creates the prescription under the doctor’s name, then the pending order, and tells the doctor', async () => {
    createNewPrescription.mockImplementation(async (req: any, res: any) => res.status(201).json({ data: { id: 'rx1', brandName: null }, stockProbe: {} }));
    const r = await call(enterIpdOrder, { params: { admissionId: 'a1' }, body });
    expect(r.status).toBe(201);
    expect(createNewPrescription.mock.calls[0][0].body).toMatchObject({ prescribedBy: 'Dr. Rao', genericName: 'Paracetamol', quantity: 1 });
    expect(db.nurseMedOrder.create.mock.calls[0][0].data).toMatchObject({ setting: 'ipd', ipdPrescriptionId: 'rx1', doctorId: 3, enteredById: 7, patientLabel: 'Ravi · PRN 101' });
    expect(db.notification.create.mock.calls[0][0].data).toMatchObject({ userId: 50, title: 'Medicine to approve' });
  });
});

describe('enterErOrder', () => {
  it('records the treatment unsigned, marks it given if the nurse says so, and creates the order', async () => {
    db.user.findUnique.mockResolvedValue({ ...NURSE, subAdminType: 'ER Nurse' });
    db.emergency.findUnique.mockResolvedValue({ id: 5, patientName: 'Meena', patientPrn: null, prn: 'ER-9' });
    db.emergencyTreatment.create.mockResolvedValue({ id: 77 });
    const r = await call(enterErOrder, { params: { emergencyId: '5' }, body: { doctorId: 3, drug: 'Ondansetron', dose: '4 mg', route: 'IV', givenNow: true } });
    expect(r.status).toBe(201);
    const t = db.emergencyTreatment.create.mock.calls[0][0].data;
    expect(t).toMatchObject({ signedBy: null, signedAt: null, givenBy: 'nurse.anu', createdBy: 'nurse.anu' });
    expect(t.givenAt).toBeInstanceOf(Date);
    expect(db.nurseMedOrder.create.mock.calls[0][0].data).toMatchObject({ setting: 'er', emergencyTreatmentId: 77, patientLabel: 'Meena · ER ER-9' });
  });
});

describe('approve / reject', () => {
  const pending = { id: 'o1', setting: 'er', status: 'pending', doctorId: 3, enteredById: 7, emergencyTreatmentId: 77, ipdPrescriptionId: null, drug: 'X', dose: '1', patientLabel: 'P' };
  const asDoctor = { user: { id: 50, username: 'dr.rao' } };
  beforeEach(() => db.nurseMedOrder.updateMany.mockResolvedValue({ count: 1 }));

  it('only the named doctor can approve', async () => {
    db.nurseMedOrder.findUnique.mockResolvedValue({ ...pending, doctorId: 4 });
    expect((await call(approveOrder, { ...asDoctor, params: { id: 'o1' } })).status).toBe(403);
  });

  it('refuses an order already decided', async () => {
    db.nurseMedOrder.findUnique.mockResolvedValue({ ...pending, status: 'approved' });
    expect((await call(approveOrder, { ...asDoctor, params: { id: 'o1' } })).status).toBe(409);
  });

  it('approving an ER order signs the treatment with the doctor’s name', async () => {
    db.nurseMedOrder.findUnique.mockResolvedValue(pending);
    expect((await call(approveOrder, { ...asDoctor, params: { id: 'o1' } })).status).toBe(200);
    expect(db.emergencyTreatment.update.mock.calls[0][0]).toMatchObject({ where: { id: 77 }, data: { signedBy: 'Dr. Rao' } });
  });

  it('approve-many reports each one', async () => {
    db.nurseMedOrder.findUnique.mockImplementation(async ({ where }: any) => (where.id === 'bad' ? null : { ...pending, id: where.id }));
    const r = await call(approveMany, { ...asDoctor, body: { ids: ['o1', 'o2', 'bad'] } });
    expect(r.body.data.approved).toBe(2);
    expect(r.body.data.results.find((x: any) => x.id === 'bad').ok).toBe(false);
  });

  it('reject needs a reason, stops the IPD prescription and tells the nurse', async () => {
    db.nurseMedOrder.findUnique.mockResolvedValue({ ...pending, setting: 'ipd', emergencyTreatmentId: null, ipdPrescriptionId: 'rx1' });
    expect((await call(rejectOrder, { ...asDoctor, params: { id: 'o1' }, body: {} })).status).toBe(400);
    discontinuePrescription.mockImplementation(async (_req: any, res: any) => res.status(200).json({}));
    const r = await call(rejectOrder, { ...asDoctor, params: { id: 'o1' }, body: { reason: 'Wrong dose' } });
    expect(r.status).toBe(200);
    expect(discontinuePrescription.mock.calls[0][0].params).toEqual({ prescriptionId: 'rx1' });
    expect(db.notification.create.mock.calls[0][0].data).toMatchObject({ userId: 7, title: 'Medicine rejected', isCritical: true });
  });
});
