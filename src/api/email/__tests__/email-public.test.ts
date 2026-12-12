/**
 * Website email endpoints: anonymous callers may only mail the hospital's own
 * inboxes; staff keep choosing recipients.
 */
import type { Request, Response } from 'express';

const sendMail = jest.fn().mockResolvedValue({ messageId: 'x' });
jest.mock('nodemailer', () => ({ __esModule: true, default: { createTransport: () => ({ sendMail: (...a: unknown[]) => sendMail(...a) }) } }));
const axiosPost = jest.fn().mockResolvedValue({ data: {} });
jest.mock('axios', () => ({ __esModule: true, default: { post: (...a: unknown[]) => axiosPost(...a), get: jest.fn(), isAxiosError: () => false } }));
const sendPublicDoorstepAck = jest.fn().mockResolvedValue(undefined);
jest.mock('../../../service/public-messaging', () => ({
  ...jest.requireActual('../../../service/public-messaging'),
  sendPublicDoorstepAck: (...a: unknown[]) => sendPublicDoorstepAck(...a),
}));
jest.mock('../../whatsapp/whatsapp.controller', () => ({ sendGoBuzzMessage: jest.fn(), formatGoBuzzNumber: (p: string) => p }));

import { sendEmail, conditionalEmail, sendServiceEmail, sendMailtoLab } from '../email.controller';

let ipSeq = 0;
const call = async (handler: (req: Request, res: Response) => Promise<void>, body: any, user?: object, file?: any) => {
  const res: any = {};
  res.status = jest.fn().mockImplementation((c: number) => { res.statusCode = c; return res; });
  res.json = jest.fn().mockImplementation((b: unknown) => { res.body = b; return res; });
  await handler({ body, user, file, ip: `10.0.0.${++ipSeq}`, socket: {} } as unknown as Request, res as Response);
  return res as { statusCode: number; body: any };
};

beforeEach(() => { sendMail.mockClear(); axiosPost.mockClear(); sendPublicDoorstepAck.mockClear(); });

describe('POST /email/send-email', () => {
  const details = { doctorName: 'Dr. X', patientName: 'Ravi', appointmentDate: '2026-12-10', appointmentTime: '10:00' };

  it('anonymous front-office lead goes only to hospital inboxes', async () => {
    const r = await call(sendEmail, { to: ['attacker@example.com', 'patientservices@rashtrotthanahospital.com'], status: 'frontoffice', appointmentDetails: details });
    expect(r.statusCode).toBe(200);
    expect(sendMail.mock.calls[0][0].to).toBe('patientservices@rashtrotthanahospital.com');
  });

  it('anonymous cannot mail a patient-style message to any address', async () => {
    const r = await call(sendEmail, { to: 'victim@example.com', status: 'confirmed', recipientType: 'patient', appointmentDetails: details });
    expect(r.statusCode).toBe(401);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('staff keep choosing the recipient', async () => {
    const r = await call(sendEmail, { to: 'patient@example.com', status: 'confirmed', recipientType: 'patient', appointmentDetails: details }, { id: 1 });
    expect(r.statusCode).toBe(200);
    expect(sendMail.mock.calls[0][0].to).toBe('patient@example.com');
  });
});

describe('POST /email/send-pages-email', () => {
  it('anonymous: hospital inbox only, no WhatsApp to an unlisted number', async () => {
    delete process.env.WEBSITE_LEAD_WHATSAPP_NUMBERS;
    const r = await call(conditionalEmail, {
      to: ['someone@gmail.com'], whatsappNumber: ['916382348092'], status: 'Callback-Form',
      appointmentDetails: { name: 'A', phone: '9', address: 'x', page: 'Cardiac' },
    });
    expect(r.statusCode).toBe(200);
    expect(sendMail.mock.calls[0][0].to).toBe('patientservices@rashtrotthanahospital.com');
    expect(axiosPost).not.toHaveBeenCalled();
  });

  it('anonymous: WhatsApp lead alert only to listed staff numbers', async () => {
    process.env.WEBSITE_LEAD_WHATSAPP_NUMBERS = '919000000001';
    await call(conditionalEmail, {
      to: [], whatsappNumber: ['919000000001', '916382348092'], status: 'Contact-Page',
      appointmentDetails: { name: 'A', phone: '9', service: 's', message: 'm' },
    });
    expect(axiosPost).toHaveBeenCalledTimes(1);
    expect(axiosPost.mock.calls[0][1].to).toBe('919000000001');
    delete process.env.WEBSITE_LEAD_WHATSAPP_NUMBERS;
  });

  it('unknown page: 404 and nothing is sent', async () => {
    const r = await call(conditionalEmail, { to: [], status: 'Nope', appointmentDetails: {} });
    expect(r.statusCode).toBe(404);
    expect(sendMail).not.toHaveBeenCalled();
  });
});

it('POST /email/send-website-email: anonymous recipient forced to hospital inbox', async () => {
  await call(sendServiceEmail, { to: 'victim@example.com', appointmentDetails: { firstName: 'A' } });
  expect(sendMail.mock.calls[0][0].to).toBe('patientservices@rashtrotthanahospital.com');
});

describe('POST /email/send-email-lab', () => {
  const pdf = { originalname: '../../etc/passwd.exe', buffer: Buffer.from('%PDF-1.4\n%test') };

  it('mails the lab with a safe file name and acknowledges the patient from the server', async () => {
    const r = await call(sendMailtoLab, { name: 'Meena', contact: '9811111111', address: 'Blr', service: 'Blood Sample Collection' }, undefined, pdf);
    expect(r.statusCode).toBe(200);
    const mail = sendMail.mock.calls[0][0];
    expect(mail.to).toBe('laboratory@rashtrotthanahospital.com');
    expect(mail.attachments[0].filename).toBe('passwd.pdf');
    expect(sendPublicDoorstepAck).toHaveBeenCalledWith('9811111111', 'Meena', 'Blood Sample Collection');
  });

  it('missing file: 400 and nothing else runs', async () => {
    const r = await call(sendMailtoLab, { name: 'M', contact: '1', address: 'a', service: 'Pharmacy' });
    expect(r.statusCode).toBe(400);
    expect(sendMail).not.toHaveBeenCalled();
    expect(sendPublicDoorstepAck).not.toHaveBeenCalled();
  });
});
