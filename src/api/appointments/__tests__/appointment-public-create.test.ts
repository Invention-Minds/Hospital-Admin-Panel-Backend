/**
 * POST /api/appointments without a login (website / chatbot): the request is
 * always 'pending', the doctor comes from the DB, and the patient
 * acknowledgement is sent by the server from the saved row.
 */
import type { Request, Response } from 'express';

const tx = {
  appointment: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn() },
  bookedSlot: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn() },
};
const notificationCreate = jest.fn().mockResolvedValue({ id: 1 });

jest.mock('@prisma/client', () => ({
  PrismaClient: jest.fn().mockImplementation(() => ({
    $transaction: (fn: (t: typeof tx) => unknown) => fn(tx),
    notification: { create: (...a: unknown[]) => notificationCreate(...a) },
  })),
  AppointmentStatus: { pending: 'pending', completed: 'completed', confirmed: 'confirmed', cancelled: 'cancelled' },
}));
const getDoctorById = jest.fn();
jest.mock('../../doctor/doctor.repository', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    getDoctorById: (...a: unknown[]) => getDoctorById(...a),
    getDoctorAvailability: jest.fn().mockResolvedValue({ slotDuration: 15, availableFrom: '09:00-17:00' }),
  })),
}));
jest.mock('../appointment.resolver', () => ({ __esModule: true, default: jest.fn().mockImplementation(() => ({})) }));
jest.mock('../appointment.repository', () => ({ __esModule: true, default: jest.fn().mockImplementation(() => ({})) }));
const sendGoBuzzMessage = jest.fn().mockResolvedValue({ data: {} });
const sendConfirmedWhatsApp = jest.fn();
jest.mock('../../whatsapp/whatsapp.controller', () => ({
  sendConfirmedWhatsApp: (...a: unknown[]) => sendConfirmedWhatsApp(...a),
  sendGoBuzzMessage: (...a: unknown[]) => sendGoBuzzMessage(...a),
  formatGoBuzzNumber: (p: string) => p,
}));
const sendConfirmedSMS = jest.fn();
jest.mock('../../sms/sms.controller', () => ({ sendConfirmedSMS: (...a: unknown[]) => sendConfirmedSMS(...a) }));
jest.mock('../../../service/whatsapp-notify.service', () => ({
  notifyAppointmentConfirmed: jest.fn().mockResolvedValue(undefined),
  notifyAppointmentCancelled: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../../service/appointment-event', () => ({
  recordAppointmentEvent: jest.fn(), classifyAppointmentChange: jest.fn().mockReturnValue(null),
  slotSnapshot: jest.fn().mockReturnValue({}), subjectSnapshot: jest.fn().mockReturnValue({}),
}));
const sendPublicBookingAck = jest.fn().mockResolvedValue(undefined);
jest.mock('../../../service/public-messaging', () => ({
  ...jest.requireActual('../../../service/public-messaging'),
  sendPublicBookingAck: (...a: unknown[]) => sendPublicBookingAck(...a),
}));

import { createAppointment } from '../appointment.controller';

let ipSeq = 0;
const run = async (body: Record<string, unknown>, user?: object) => {
  const res: any = {};
  res.status = jest.fn().mockImplementation((c: number) => { res.statusCode = c; return res; });
  res.json = jest.fn().mockImplementation((b: unknown) => { res.body = b; return res; });
  await createAppointment({ body, user, ip: `10.2.0.${++ipSeq}`, socket: {}, headers: {} } as unknown as Request, res as Response);
  return res as { statusCode: number; body: any };
};

const websiteBody = {
  patientName: 'Ravi http://evil.example',
  prefix: 'Mr.',
  phoneNumber: '9811111111',
  doctorName: 'Fake Name visit evil.com',
  doctorId: 2,
  department: 'ENT',
  date: '2026-12-20',
  time: '10:00',
  requestVia: 'Online',
  status: 'confirmed', // a tampered request
  prnNumber: 'PRN0042',
  userId: 99,
};

beforeEach(() => {
  jest.clearAllMocks();
  tx.appointment.create.mockImplementation(({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: 7, ...data }));
  getDoctorById.mockResolvedValue({ id: 2, name: 'Dr. Bhavya', doctorType: 'Consultant', phone_number: '919880000000' });
});

it('anonymous: saved as pending with DB doctor name, cleaned patient name, no PRN/user', async () => {
  const r = await run(websiteBody);
  expect(r.statusCode).toBe(201);
  const data = tx.appointment.create.mock.calls[0][0].data;
  expect(data).toMatchObject({ status: 'pending', doctorName: 'Dr. Bhavya', patientName: 'Ravi http evil example', prefix: 'Mr.', requestVia: 'Online' });
  expect(data.prnNumber).toBeUndefined();
  expect(data.userId).toBeUndefined();
  expect(tx.bookedSlot.create).not.toHaveBeenCalled();
  // no confirmation messages; the acknowledgement comes from the saved row
  expect(sendConfirmedWhatsApp).not.toHaveBeenCalled();
  expect(sendConfirmedSMS).not.toHaveBeenCalled();
  expect(sendPublicBookingAck).toHaveBeenCalledWith(expect.objectContaining({ id: 7, phoneNumber: '9811111111' }), 'website');
});

it('anonymous chatbot booking is acknowledged with the chatbot channel', async () => {
  await run({ ...websiteBody, channel: 'chatbot' });
  expect(sendPublicBookingAck.mock.calls[0][1]).toBe('chatbot');
});

it('anonymous with an unknown doctor: 400, nothing saved', async () => {
  getDoctorById.mockResolvedValue(null);
  const r = await run(websiteBody);
  expect(r.statusCode).toBe(400);
  expect(tx.appointment.create).not.toHaveBeenCalled();
});

it('staff booking keeps its status and sends the confirmed messages, no public ack', async () => {
  const r = await run({ ...websiteBody, patientName: 'Ravi', doctorName: 'Dr. Bhavya', requestVia: 'Call' }, { id: 1, username: 'desk' });
  expect(r.statusCode).toBe(201);
  expect(tx.appointment.create.mock.calls[0][0].data.status).toBe('confirmed');
  expect(sendConfirmedWhatsApp).toHaveBeenCalled();
  expect(sendPublicBookingAck).not.toHaveBeenCalled();
});
