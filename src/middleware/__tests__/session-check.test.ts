jest.mock('../../service/prisma-client', () => ({
  __esModule: true,
  default: {
    user: { findUnique: jest.fn() },
    maintenance: { findFirst: jest.fn().mockResolvedValue(null) },
  },
}));

import jwt from 'jsonwebtoken';
import prisma from '../../service/prisma-client';
import { authenticateToken, sessionUserOk } from '../middleware';

const SECRET = 'y'.repeat(40);
const findUnique = (prisma as any).user.findUnique as jest.Mock;

const call = async (token: string) => {
  const res: any = { sendStatus: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  await authenticateToken({ headers: { authorization: `Bearer ${token}` } } as any, res, next);
  return { res, next };
};

describe('session check', () => {
  beforeAll(() => { process.env.JWT_SECRET = SECRET; });
  beforeEach(() => findUnique.mockReset());

  it('allows an active user with a token issued after the last password change', async () => {
    findUnique.mockResolvedValue({ isActive: true, passwordChangedAt: new Date(Date.now() - 60_000) });
    const { next } = await call(jwt.sign({ id: 5, username: 'a' }, SECRET));
    expect(next).toHaveBeenCalled();
  });

  it('rejects (403) a deactivated user', async () => {
    findUnique.mockResolvedValue({ isActive: false, passwordChangedAt: null });
    const { res, next } = await call(jwt.sign({ id: 5, username: 'a' }, SECRET));
    expect(res.sendStatus).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('rejects (403) a deleted user', async () => {
    findUnique.mockResolvedValue(null);
    const { res } = await call(jwt.sign({ id: 5, username: 'a' }, SECRET));
    expect(res.sendStatus).toHaveBeenCalledWith(403);
  });

  it('rejects a token issued before the password was changed', async () => {
    const iat = Math.floor(Date.now() / 1000) - 3600;
    findUnique.mockResolvedValue({ isActive: true, passwordChangedAt: new Date((iat + 60) * 1000) });
    const { res } = await call(jwt.sign({ id: 5, username: 'a', iat }, SECRET));
    expect(res.sendStatus).toHaveBeenCalledWith(403);
  });

  it('a token issued in the same second as the change is still valid', async () => {
    const now = Date.now();
    findUnique.mockResolvedValue({ isActive: true, passwordChangedAt: new Date(now) });
    expect(await sessionUserOk({ id: 5, iat: Math.floor(now / 1000) })).toBe(true);
  });

  it('purpose tokens and bad signatures stay 403 without a DB lookup', async () => {
    expect((await call(jwt.sign({ id: 5, purpose: 'download' }, SECRET))).res.sendStatus).toHaveBeenCalledWith(403);
    expect((await call(jwt.sign({ id: 5 }, 'wrong-secret-wrong-secret-wrong-secret'))).res.sendStatus).toHaveBeenCalledWith(403);
    expect(findUnique).not.toHaveBeenCalled();
  });
});
