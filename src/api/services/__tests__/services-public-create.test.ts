/**
 * POST /api/services without a login (website package form): only the form's
 * fields are saved, always 'pending', and the WhatsApp echoes plain text only.
 */
import type { Request, Response } from 'express';

const serviceCreate = jest.fn();
jest.mock('@prisma/client', () => ({
  PrismaClient: jest.fn().mockImplementation(() => ({
    service: { create: (...a: unknown[]) => serviceCreate(...a) },
    notification: { create: jest.fn().mockResolvedValue({ id: 1 }) },
  })),
}));
jest.mock('../../appointments/appointment.controller', () => ({ notifyPendingAppointments: jest.fn() }));
const sendGoBuzzMessage = jest.fn().mockResolvedValue({ data: {} });
jest.mock('../../whatsapp/whatsapp.controller', () => ({
  sendGoBuzzMessage: (...a: unknown[]) => sendGoBuzzMessage(...a),
  formatGoBuzzNumber: (p: string) => p,
  sendServiceWhatsappMessage: jest.fn(),
  updateEstimation: jest.fn(),
}));
jest.mock('../../../service/appointment-event', () => ({
  recordAppointmentEvent: jest.fn(), slotSnapshot: jest.fn(), subjectSnapshot: jest.fn(),
}));
jest.mock('node-cron', () => ({ __esModule: true, default: { schedule: jest.fn() }, schedule: jest.fn() }));

import { createService } from '../services.controller';

let ipSeq = 0;
const run = async (body: Record<string, unknown>, user?: object) => {
  const res: any = {};
  res.status = jest.fn().mockImplementation((c: number) => { res.statusCode = c; return res; });
  res.json = jest.fn().mockImplementation((b: unknown) => { res.body = b; return res; });
  await createService({ body, user, ip: `10.3.0.${++ipSeq}`, socket: {} } as unknown as Request, res as Response);
  await new Promise((r) => setImmediate(r));
  return res as { statusCode: number; body: any };
};

beforeEach(() => {
  jest.clearAllMocks();
  serviceCreate.mockImplementation(({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: 3, ...data }));
});

it('anonymous: only form fields, pending, plain-text names in the WhatsApp', async () => {
  const r = await run({
    firstName: 'Asha', lastName: 'K www.evil.com', phoneNumber: '9811111111', email: 'a@b.c',
    appointmentDate: '2026-12-20', packageId: '4', packageName: 'Gold Check http://evil.com',
    requestVia: 'Online', appointmentStatus: 'confirmed', userId: 9, checkedIn: true,
    repeatChecked: false, daysInterval: 0, numberOfTimes: 0, repeatedDates: [],
  });
  expect(r.statusCode).toBe(201);
  const data = serviceCreate.mock.calls[0][0].data;
  expect(data).toMatchObject({ appointmentStatus: 'pending', requestVia: 'Online', packageName: 'Gold Check http evil com', lastName: 'K www evil com' });
  expect(data.userId).toBeUndefined();
  expect(data.checkedIn).toBeUndefined();
  expect(sendGoBuzzMessage.mock.calls[0][0].template.name).toBe('package_received');
});

it('staff: body kept as sent', async () => {
  await run({
    firstName: 'Asha', lastName: 'K', phoneNumber: '9811111111', appointmentDate: '2026-12-20',
    packageId: '4', packageName: 'Gold', requestVia: 'Call', appointmentStatus: 'confirmed', repeatChecked: false,
  }, { id: 1 });
  expect(serviceCreate.mock.calls[0][0].data.appointmentStatus).toBe('confirmed');
});
