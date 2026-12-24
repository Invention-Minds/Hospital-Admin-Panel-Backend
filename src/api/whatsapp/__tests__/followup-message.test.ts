/**
 * POST /api/whatsapp/send-followup-message â€” GoBuzz confirms a send with
 * `messages[0].id`. The old check (`code === "200"`, Pinnacle's format) made
 * every successful send come back as a 500.
 */

import type { Request, Response } from 'express';

const post = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { post, get: jest.fn(), create: jest.fn() }, post }));
jest.mock('node-cron', () => ({ schedule: jest.fn(() => ({ stop: jest.fn() })) }));
jest.mock('../../../service/prisma-client', () => ({ __esModule: true, default: {} }));
jest.mock('../../appointments/appointment.controller', () => ({
  notifyPendingAppointments: jest.fn(), messageSent: jest.fn(), adminAlertSent: jest.fn(),
}));
jest.mock('../../attendance/attendance.store', () => ({ getActiveToday: jest.fn(), sameRoom: jest.fn() }));
jest.mock('../../screenshot/screenshot.controller', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../../services/services.controller', () => ({
  callRepeatedAppointments: jest.fn(), processRepeatedAppointments: jest.fn(),
}));
jest.mock('../../therapy/therapy.controller', () => ({ sendTherapyReminders: jest.fn() }));
jest.mock('../../../service/notification-recipients', () => ({ getRecipientPhones: jest.fn() }));
jest.mock('../../../service/appointment-event', () => ({
  recordAppointmentEvent: jest.fn(), recordAppointmentEventSystem: jest.fn(),
  slotSnapshot: jest.fn(), subjectSnapshot: jest.fn(),
}));

import { sendWhatsAppFollowUpMessage } from '../whatsapp.controller';

const run = async () => {
  const res: any = {};
  res.status = jest.fn().mockImplementation((c: number) => { res.statusCode = c; return res; });
  res.json = jest.fn().mockImplementation((b: unknown) => { res.body = b; return res; });
  await sendWhatsAppFollowUpMessage(
    { body: { patientName: 'Test', prefix: 'Mr.', phoneNumber: '9876543210', doctorName: 'Dr. X' } } as Request,
    res as Response,
  );
  return res as { statusCode: number; body: any };
};

beforeEach(() => post.mockReset());

describe('send-followup-message', () => {
  it('returns 200 when GoBuzz returns a message id', async () => {
    post.mockResolvedValue({ data: { messaging_product: 'whatsapp', messages: [{ id: 'wamid.ABC' }] } });
    const res = await run();
    expect(res.statusCode).toBe(200);
    expect(post.mock.calls[0][1].template.name).toBe('followup_appt_remainder');
  });

  it('returns 502 when GoBuzz answers without a message id', async () => {
    post.mockResolvedValue({ data: { error: 'something' } });
    const res = await run();
    expect(res.statusCode).toBe(502);
  });

  it('returns 502 with the GoBuzz reason when GoBuzz rejects the send', async () => {
    post.mockRejectedValue({ response: { status: 400, data: { error: { message: 'template paused' } } } });
    const res = await run();
    expect(res.statusCode).toBe(502);
    expect(res.body.data).toEqual({ error: { message: 'template paused' } });
  });

  it('returns 500 on an unexpected error', async () => {
    post.mockRejectedValue(new Error('network down'));
    const res = await run();
    expect(res.statusCode).toBe(500);
  });
});
