/**
 * POST /api/download-otp/authorize with the picture puzzle switched off
 * (DOWNLOAD_CAPTCHA_ENABLED = false): the email-OTP grant and a reason are
 * still required and the download is still logged, but no captcha answer is.
 */

import type { Request, Response } from 'express';

const isValidDownloadGrant = jest.fn();
const verifyCaptcha = jest.fn();
const signDownloadTicket = jest.fn().mockReturnValue('ticket-1');

jest.mock('../../../middleware/middleware', () => ({ authenticateToken: (_req: any, _res: any, next: any) => next() }));
jest.mock('../../../middleware/require-role', () => ({ requireRole: () => (_req: any, _res: any, next: any) => next() }));
jest.mock('../../../service/account-security.service', () => {
  class SecurityError extends Error { constructor(public status: number, message: string) { super(message); } }
  return {
    SecurityError,
    isValidDownloadGrant: (...a: unknown[]) => isValidDownloadGrant(...a),
    verifyCaptcha: (...a: unknown[]) => verifyCaptcha(...a),
    signDownloadTicket: (...a: unknown[]) => signDownloadTicket(...a),
    createCaptcha: jest.fn(), maskEmail: jest.fn(), sendEmailOtp: jest.fn(), signDownloadGrant: jest.fn(), verifyEmailOtp: jest.fn(),
  };
});
const prismaMock = {
  user: { findUnique: jest.fn() },
  downloadLog: { count: jest.fn(), create: jest.fn() },
};
jest.mock('../../../service/prisma-client', () => ({ __esModule: true, default: prismaMock }));

import router, { DOWNLOAD_CAPTCHA_ENABLED } from '../download-otp.routes';

// The last handler on the POST /authorize route.
const authorize = (() => {
  const layer = (router as any).stack.find((l: any) => l.route?.path === '/authorize' && l.route.methods.post);
  const s = layer.route.stack;
  return s[s.length - 1].handle as (req: Request, res: Response) => Promise<void>;
})();

const run = async (body: Record<string, unknown>) => {
  const res: any = {};
  res.status = jest.fn().mockImplementation((c: number) => { res.statusCode = c; return res; });
  res.json = jest.fn().mockImplementation((b: unknown) => { res.body = b; return res; });
  await authorize({ body, headers: { 'x-download-grant': 'g', 'user-agent': 'jest' }, ip: '127.0.0.1', user: { id: 35 } } as unknown as Request, res);
  return res as { statusCode: number; body: any };
};

beforeEach(() => {
  jest.clearAllMocks();
  isValidDownloadGrant.mockReturnValue(true);
  prismaMock.user.findUnique.mockResolvedValue({ username: 'doc', employeeId: 'EMP1', role: 'doctor' });
  prismaMock.downloadLog.count.mockResolvedValue(6);
  prismaMock.downloadLog.create.mockResolvedValue({ id: 'log-1', downloadRef: 'EMP1-20261208-101010-0007' });
});

it('the puzzle is switched off', () => {
  expect(DOWNLOAD_CAPTCHA_ENABLED).toBe(false);
});

it('downloads with just the OTP grant and a reason — no captcha answer needed', async () => {
  const res = await run({ reason: 'Patient asked for a copy', label: 'Visit summary' });
  expect(res.statusCode).toBe(200);
  expect(verifyCaptcha).not.toHaveBeenCalled();
  expect(res.body).toEqual({ logId: 'log-1', downloadRef: 'EMP1-20261208-101010-0007', ticket: 'ticket-1' });
  expect(prismaMock.downloadLog.create.mock.calls[0][0].data).toMatchObject({ userId: 35, reason: 'Patient asked for a copy', label: 'Visit summary' });
});

it('still refuses without the email-OTP grant', async () => {
  isValidDownloadGrant.mockReturnValue(false);
  const res = await run({ reason: 'Patient asked for a copy' });
  expect(res.statusCode).toBe(428);
  expect(prismaMock.downloadLog.create).not.toHaveBeenCalled();
});

it('still refuses without a reason', async () => {
  const res = await run({ reason: 'ok' });
  expect(res.statusCode).toBe(400);
  expect(prismaMock.downloadLog.create).not.toHaveBeenCalled();
});
