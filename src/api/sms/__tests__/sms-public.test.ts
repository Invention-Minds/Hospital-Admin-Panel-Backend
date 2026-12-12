/**
 * SMS endpoints the website calls: anonymous callers can no longer send the
 * "received" SMS (the server does it on booking) and may only send a real OTP.
 */
import type { Request, Response } from 'express';

const axiosGet = jest.fn().mockResolvedValue({ data: { ok: true } });
jest.mock('axios', () => ({ __esModule: true, default: { get: (...a: unknown[]) => axiosGet(...a), post: jest.fn() } }));
jest.mock('../../whatsapp/whatsapp.controller', () => ({ sendGoBuzzMessage: jest.fn(), formatGoBuzzNumber: (p: string) => p }));

import { sendSMS, sendSMSChatbot } from '../sms.controller';

let ipSeq = 0;
const call = async (handler: (req: Request, res: Response) => Promise<void>, body: any, user?: object) => {
  const res: any = {};
  res.status = jest.fn().mockImplementation((c: number) => { res.statusCode = c; return res; });
  res.json = jest.fn().mockImplementation((b: unknown) => { res.body = b; return res; });
  await handler({ body, user, ip: `10.1.0.${++ipSeq}`, socket: {} } as unknown as Request, res as Response);
  return res as { statusCode: number; body: any };
};

beforeEach(() => axiosGet.mockClear());

it('anonymous /sms/send-sms: 200, nothing sent', async () => {
  const r = await call(sendSMS, { patientPhoneNumber: '919811111111', status: 'received', patientName: 'X' });
  expect(r.statusCode).toBe(200);
  expect(axiosGet).not.toHaveBeenCalled();
});

it('staff /sms/send-sms still sends', async () => {
  await call(sendSMS, { patientPhoneNumber: '919811111111', doctorPhoneNumber: '919800000000', status: 'confirmed', patientName: 'X', date: '2026-12-10' }, { id: 1 });
  expect(axiosGet).toHaveBeenCalled();
});

describe('anonymous /sms/sms-chatbot', () => {
  it('"received" (no OTP): 200, nothing sent', async () => {
    const r = await call(sendSMSChatbot, { patientName: 'X', service: 'Appointment', patientPhoneNumber: '9811111111' });
    expect(r.statusCode).toBe(200);
    expect(axiosGet).not.toHaveBeenCalled();
  });

  it('OTP with text instead of a code: 400', async () => {
    const r = await call(sendSMSChatbot, { patientName: 'X', otp: 'visit evil.com', service: 'A', patientPhoneNumber: '9811111111' });
    expect(r.statusCode).toBe(400);
    expect(axiosGet).not.toHaveBeenCalled();
  });

  it('real OTP: sent to the normalised number with a cleaned name', async () => {
    const r = await call(sendSMSChatbot, { patientName: 'Ravi www.evil.com', otp: '4821', service: 'Appointment', patientPhoneNumber: '98222 22222' });
    expect(r.statusCode).toBe(200);
    const url = decodeURIComponent(String(axiosGet.mock.calls[0][0]));
    expect(url).toContain('/919822222222/');
    expect(url).toContain('Dear Ravi www evil com, 4821 is your One Time Password');
  });

  it('at most 5 OTPs per phone per hour', async () => {
    const codes = [];
    for (let i = 0; i < 7; i++) {
      codes.push((await call(sendSMSChatbot, { patientName: 'R', otp: '1111', service: 'A', patientPhoneNumber: '9833333333' })).statusCode);
    }
    expect(codes).toEqual([200, 200, 200, 200, 200, 429, 429]);
  });
});
