/**
 * Doctors see a patient's clinical identity but not their contact details:
 * reads are redacted, registration / edits / phone lookups are refused.
 */

import type { Request, Response } from 'express';

const userMock = { findUnique: jest.fn() };
const patientDetailsMock = { findMany: jest.fn(), findUnique: jest.fn() };
const empty = { findMany: jest.fn().mockResolvedValue([]) };

jest.mock('../../../service/prisma-client', () => ({
  __esModule: true,
  default: {
    user: userMock,
    patientDetails: patientDetailsMock,
    appointment: { findMany: jest.fn() },
    serviceAppointments: empty,
    service: empty,
    doctorNote: empty,
    prescription: empty,
    historyNotes: empty,
    investigationOrder: empty,
    oPDAssessment: empty,
    ophthalmologyPrescription: empty,
  },
}));
jest.mock('@prisma/client', () => ({
  PrismaClient: jest.fn().mockImplementation(() => ({ patientDetails: patientDetailsMock })),
}));
jest.mock('../../patient/patient-helper', () => ({ generatePRN: jest.fn(), syncPatientToHmis: jest.fn() }));

import prisma from '../../../service/prisma-client';
import { blockDoctors, redactPatientContact, scopePatientContact } from '../patient-contact';
import { PatientController } from '../../patient/patient.controller';

const patientRow = {
  id: 1, prn: 42, name: 'Asha', age: '30', gender: 'female', bloodGroup: 'O+', knownAllergies: 'penicillin',
  mobileNo: '9000000001', contactNo: '9000000002', email: 'a@x.in',
  address: '1 Main Rd', area: 'JP Nagar', city: 'Bengaluru', district: 'Bengaluru Urban', state: 'KA', pin: '560078',
  nextOfKinName: 'Ravi', nextOfKinRelation: 'spouse', nextOfKinPhone: '9000000003',
  abhaIdHash: 'h', abhaIdLast4: '1234', created_at: new Date('2026-01-01T00:00:00Z'),
};
const CLINICAL = { id: 1, prn: 42, name: 'Asha', age: '30', gender: 'female', bloodGroup: 'O+', knownAllergies: 'penicillin' };

const mockRes = () => {
  const res: any = { locals: {} };
  res.status = jest.fn().mockImplementation((c: number) => { res.statusCode = c; return res; });
  res.json = jest.fn().mockImplementation((b: any) => { res.body = b; return res; });
  res.send = res.json;
  return res;
};
const asRole = (role: string) => userMock.findUnique.mockResolvedValue({ role });
const req = (extra: Record<string, unknown> = {}) => ({ user: { id: 5, username: 'u' }, ...extra }) as unknown as Request;

beforeEach(() => jest.clearAllMocks());

describe('redactPatientContact', () => {
  it('removes contact keys and keeps clinical fields and dates', () => {
    const out: any = redactPatientContact(patientRow);
    expect(out).toEqual({ ...CLINICAL, created_at: patientRow.created_at });
    expect(out.created_at).toBeInstanceOf(Date);
  });

  it('removes them at any depth, inside arrays too', () => {
    const out: any = redactPatientContact({ appointments: [{ id: 9, phoneNumber: '9', email: 'e', patientName: 'Asha' }] });
    expect(out).toEqual({ appointments: [{ id: 9, patientName: 'Asha' }] });
  });

  it('does not mutate the input', () => {
    const input = { mobileNo: '9' };
    redactPatientContact(input);
    expect(input).toEqual({ mobileNo: '9' });
  });
});

describe('scopePatientContact / blockDoctors', () => {
  it('flags doctors for redaction and leaves other roles alone', async () => {
    for (const [role, hide] of [['doctor', true], ['admin', false], ['sub_admin', false], ['super_admin', false]] as const) {
      asRole(role);
      const res = mockRes();
      const next = jest.fn();
      await scopePatientContact(req(), res, next);
      expect(res.locals.hidePatientContact).toBe(hide);
      expect(next).toHaveBeenCalled();
    }
  });

  it('reads the role from the DB, not the token', async () => {
    asRole('admin');
    const res = mockRes();
    await scopePatientContact(req({ user: { id: 5, username: 'x', role: 'doctor' } }), res, jest.fn());
    expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { id: 5 }, select: { role: true } });
    expect(res.locals.hidePatientContact).toBe(false);
  });

  it('refuses doctors with 403', async () => {
    asRole('doctor');
    const res = mockRes();
    const next = jest.fn();
    await blockDoctors(req(), res, next);
    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('lets front-desk roles through', async () => {
    asRole('sub_admin');
    const next = jest.fn();
    await blockDoctors(req(), mockRes(), next);
    expect(next).toHaveBeenCalled();
  });
});

describe('PatientController reads for doctors', () => {
  const controller = new PatientController();

  it('getDetailsByPRN strips patient and appointment contact details for doctors', async () => {
    patientDetailsMock.findUnique.mockResolvedValue(patientRow);
    (prisma.appointment.findMany as jest.Mock).mockResolvedValue([{ id: 9, prnNumber: 42, phoneNumber: '9000000001', email: 'a@x.in', date: '2026-12-01' }]);
    const res = mockRes();
    res.locals.hidePatientContact = true;

    await controller.getDetailsByPRN(req({ body: { prnNumber: 42 } }), res as Response);

    expect(res.body.patientData).toEqual({ ...CLINICAL, created_at: patientRow.created_at });
    expect(res.body.appointments).toEqual([{ id: 9, prnNumber: 42, date: '2026-12-01' }]);
  });

  it('getDetailsByPRN is unchanged for other roles', async () => {
    patientDetailsMock.findUnique.mockResolvedValue(patientRow);
    (prisma.appointment.findMany as jest.Mock).mockResolvedValue([]);
    const res = mockRes();

    await controller.getDetailsByPRN(req({ body: { prnNumber: 42 } }), res as Response);

    expect(res.body.patientData.mobileNo).toBe('9000000001');
  });
});
