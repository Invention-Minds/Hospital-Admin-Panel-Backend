/**
 * PUT /api/appointments/:id — confirming a pending (e.g. Online) appointment at
 * its unchanged slot must be rejected (409) when another appointment already
 * holds that slot. Pending appointments hold no BookedSlot, so the desk can
 * book the same time for someone else in the meantime; before this check the
 * confirm went through and double-booked the slot.
 */

import type { Request, Response } from 'express';

const tx = {
  appointment: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
  bookedSlot: { findFirst: jest.fn(), deleteMany: jest.fn(), updateMany: jest.fn(), create: jest.fn() },
};

jest.mock('@prisma/client', () => ({
  PrismaClient: jest.fn().mockImplementation(() => ({
    $transaction: (fn: (t: typeof tx) => unknown) => fn(tx),
  })),
  AppointmentStatus: { pending: 'pending', completed: 'completed', confirmed: 'confirmed', cancelled: 'cancelled' },
}));
jest.mock('../appointment.resolver', () => ({ __esModule: true, default: jest.fn().mockImplementation(() => ({})) }));
jest.mock('../appointment.repository', () => ({ __esModule: true, default: jest.fn().mockImplementation(() => ({})) }));
jest.mock('../../doctor/doctor.repository', () => ({ __esModule: true, default: jest.fn().mockImplementation(() => ({})) }));
jest.mock('../../whatsapp/whatsapp.controller', () => ({ sendConfirmedWhatsApp: jest.fn() }));
jest.mock('../../sms/sms.controller', () => ({ sendConfirmedSMS: jest.fn() }));
jest.mock('../../../index', () => ({ notifyPendingAppointments: jest.fn() }), { virtual: true });
jest.mock('../../../service/whatsapp-notify.service', () => ({
  notifyAppointmentConfirmed: jest.fn().mockResolvedValue(undefined),
  notifyAppointmentCancelled: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../../service/appointment-event', () => ({
  recordAppointmentEvent: jest.fn(), classifyAppointmentChange: jest.fn().mockReturnValue(null),
  slotSnapshot: jest.fn().mockReturnValue({}), subjectSnapshot: jest.fn().mockReturnValue({}),
}));

import { updateAppointment } from '../appointment.controller';

const SLOT = { doctorId: 5, date: '2026-12-01', time: '10:00' };

const run = async (existing: Record<string, unknown>, body: Record<string, unknown>) => {
  tx.appointment.findUnique.mockResolvedValue({ id: 1, ...SLOT, ...existing });
  tx.appointment.update.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
    Promise.resolve({ id: 1, ...SLOT, ...existing, ...data }));
  const res: any = {};
  res.status = jest.fn().mockImplementation((c: number) => { res.statusCode = c; return res; });
  res.json = jest.fn().mockImplementation((b: unknown) => { res.body = b; return res; });
  await updateAppointment({ params: { id: '1' }, body, user: { id: 42, username: 'desk' } } as unknown as Request, res as Response);
  return res as { statusCode: number; body: any };
};

beforeEach(() => {
  jest.clearAllMocks();
  tx.appointment.findFirst.mockResolvedValue(null);
  tx.bookedSlot.findFirst.mockResolvedValue(null);
  tx.bookedSlot.updateMany.mockResolvedValue({ count: 0 });
  tx.bookedSlot.create.mockResolvedValue({});
  tx.bookedSlot.deleteMany.mockResolvedValue({ count: 0 });
});

describe('confirming a pending appointment at its own slot', () => {
  it('is rejected with 409 when another confirmed appointment has that slot', async () => {
    tx.appointment.findFirst.mockResolvedValue({ id: 2, ...SLOT, status: 'confirmed' });
    const res = await run({ status: 'pending' }, { status: 'confirmed' });
    expect(res.statusCode).toBe(409);
    expect(tx.appointment.update).not.toHaveBeenCalled();
    expect(tx.bookedSlot.create).not.toHaveBeenCalled();
  });

  it('is rejected with 409 when another appointment holds the booked slot', async () => {
    tx.bookedSlot.findFirst.mockResolvedValue({ id: 9, ...SLOT, appointmentId: 2, complete: false });
    const res = await run({ status: 'pending' }, { status: 'confirmed' });
    expect(res.statusCode).toBe(409);
    expect(tx.appointment.update).not.toHaveBeenCalled();
    expect(tx.bookedSlot.findFirst).toHaveBeenCalledWith({
      where: { ...SLOT, complete: false, appointmentId: { not: null }, NOT: { appointmentId: 1 } },
    });
  });

  it('confirms and books the slot when it is free', async () => {
    const res = await run({ status: 'pending' }, { status: 'confirmed' });
    expect(res.statusCode).toBe(200);
    expect(tx.bookedSlot.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ ...SLOT, appointmentId: 1 }),
    });
  });

  it('applies the same check when confirming a cancelled appointment at the same slot', async () => {
    tx.appointment.findFirst.mockResolvedValue({ id: 2, ...SLOT, status: 'confirmed' });
    const res = await run({ status: 'cancelled' }, { status: 'confirmed' });
    expect(res.statusCode).toBe(409);
  });
});

describe('unchanged behaviour', () => {
  it('re-saving an already-confirmed appointment skips the slot check', async () => {
    const res = await run({ status: 'confirmed' }, { status: 'confirmed', remarks: 'x' });
    expect(res.statusCode).toBe(200);
    expect(tx.appointment.findFirst).not.toHaveBeenCalled();
    expect(tx.bookedSlot.findFirst).not.toHaveBeenCalled();
  });

  it('a reschedule does not treat the UI-made ownerless reservation as a conflict', async () => {
    const res = await run({ status: 'confirmed' }, { status: 'confirmed', time: '10:30' });
    expect(res.statusCode).toBe(200);
    expect(tx.appointment.findFirst).toHaveBeenCalledTimes(1);
    expect(tx.bookedSlot.findFirst).not.toHaveBeenCalled();
  });

  it('a reschedule into a slot another confirmed appointment has is still rejected', async () => {
    tx.appointment.findFirst.mockResolvedValue({ id: 3, status: 'confirmed' });
    const res = await run({ status: 'confirmed' }, { status: 'confirmed', time: '10:30' });
    expect(res.statusCode).toBe(409);
  });

  it('a pending appointment saved as pending is not checked', async () => {
    const res = await run({ status: 'pending' }, { status: 'pending', remarks: 'x' });
    expect(res.statusCode).toBe(200);
    expect(tx.appointment.findFirst).not.toHaveBeenCalled();
  });
});
