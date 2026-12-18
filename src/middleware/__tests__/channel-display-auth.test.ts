jest.mock('../../service/prisma-client', () => ({
  __esModule: true,
  default: {
    user: { findUnique: jest.fn() },
    maintenance: { findFirst: jest.fn().mockResolvedValue(null) },
    doctorAssignment: { findFirst: jest.fn() },
    appointment: { findMany: jest.fn() },
  },
}));

import jwt from 'jsonwebtoken';
import prisma from '../../service/prisma-client';
import { authenticateChannelDisplay } from '../channel-display-auth';
import { authenticateToken } from '../middleware';
import { CHANNEL_DISPLAY_PURPOSE, channelDisplayNumber } from '../../service/account-security.service';
import channelDisplayRouter from '../../api/channel-display/channel-display.routes';

const SECRET = 'z'.repeat(40);
const db = prisma as any;
const tvUser = { isActive: true, passwordChangedAt: null, role: 'admin', employeeId: 'JMRHC6' };
const displayToken = (extra: Record<string, unknown> = {}) =>
  jwt.sign({ id: 9, username: 'tv6', purpose: CHANNEL_DISPLAY_PURPOSE, channel: 6, ...extra }, SECRET);

const resMock = () => {
  const res: any = { sendStatus: jest.fn(), json: jest.fn() };
  res.status = jest.fn().mockReturnValue(res);
  return res;
};

const display = async (token: string, channelId = '6') => {
  const res = resMock();
  const next = jest.fn();
  const req: any = { headers: { authorization: `Bearer ${token}` }, params: { channelId } };
  await authenticateChannelDisplay(req, res, next);
  return { req, res, next };
};

describe('channelDisplayNumber', () => {
  it('reads the channel from the employee ID like the web login redirect', () => {
    expect(channelDisplayNumber({ role: 'admin', employeeId: 'JMRHC6' } as any)).toBe(6);
    expect(channelDisplayNumber({ role: 'sub_admin', employeeId: 'c12' } as any)).toBe(12);
  });
  it('is null for doctors and ordinary staff IDs', () => {
    expect(channelDisplayNumber({ role: 'doctor', employeeId: 'JMRHC6' } as any)).toBeNull();
    expect(channelDisplayNumber({ role: 'admin', employeeId: 'SA001' } as any)).toBeNull();
    expect(channelDisplayNumber({ role: 'admin', employeeId: null } as any)).toBeNull();
  });
});

describe('authenticateChannelDisplay', () => {
  beforeAll(() => { process.env.JWT_SECRET = SECRET; });
  beforeEach(() => db.user.findUnique.mockReset());

  it('lets the TV in for its own channel', async () => {
    db.user.findUnique.mockResolvedValue(tvUser);
    const { req, next } = await display(displayToken());
    expect(next).toHaveBeenCalled();
    expect(req.channelDisplay).toEqual({ userId: 9, channel: 6 });
  });

  it('refuses another channel', async () => {
    db.user.findUnique.mockResolvedValue(tvUser);
    const { res, next } = await display(displayToken(), '7');
    expect(res.sendStatus).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('refuses a staff token', async () => {
    const { res, next } = await display(jwt.sign({ id: 9, username: 'tv6' }, SECRET));
    expect(res.sendStatus).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('refuses a deactivated account', async () => {
    db.user.findUnique.mockResolvedValue({ ...tvUser, isActive: false });
    expect((await display(displayToken())).res.sendStatus).toHaveBeenCalledWith(403);
  });

  it('refuses once the employee ID no longer names this channel', async () => {
    db.user.findUnique.mockResolvedValue({ ...tvUser, employeeId: 'JMRHC7' });
    expect((await display(displayToken())).res.sendStatus).toHaveBeenCalledWith(403);
  });

  it('refuses a token issued before the password was reset', async () => {
    const iat = Math.floor(Date.now() / 1000) - 3600;
    db.user.findUnique.mockResolvedValue({ ...tvUser, passwordChangedAt: new Date((iat + 60) * 1000) });
    expect((await display(displayToken({ iat }))).res.sendStatus).toHaveBeenCalledWith(403);
  });

  it('401 without a token', async () => {
    const res = resMock();
    await authenticateChannelDisplay({ headers: {}, params: { channelId: '6' } } as any, res, jest.fn());
    expect(res.sendStatus).toHaveBeenCalledWith(401);
  });
});

describe('display token on staff APIs', () => {
  beforeAll(() => { process.env.JWT_SECRET = SECRET; });

  it('is refused by authenticateToken without a DB lookup', async () => {
    db.user.findUnique.mockReset();
    const res = resMock();
    const next = jest.fn();
    await authenticateToken({ headers: { authorization: `Bearer ${displayToken()}` } } as any, res, next);
    expect(res.sendStatus).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
    expect(db.user.findUnique).not.toHaveBeenCalled();
  });
});

describe('GET /:channelId/doctors/:doctorId/queue', () => {
  // The route's own handler (after the auth middleware).
  const layer = (channelDisplayRouter as any).stack.find((l: any) => l.route?.path === '/:channelId/doctors/:doctorId/queue');
  const handler = layer.route.stack[layer.route.stack.length - 1].handle;
  const run = async (doctorId: string) => {
    const res = resMock();
    await handler({ params: { channelId: '6', doctorId }, channelDisplay: { userId: 9, channel: 6 } }, res);
    return res;
  };

  beforeEach(() => {
    db.doctorAssignment.findFirst.mockReset();
    db.appointment.findMany.mockReset();
  });

  it('refuses a doctor who is not on this channel', async () => {
    db.doctorAssignment.findFirst.mockResolvedValue(null);
    const res = await run('42');
    expect(res.status).toHaveBeenCalledWith(404);
    expect(db.appointment.findMany).not.toHaveBeenCalled();
  });

  it('selects only the fields the TV shows — no contact or record details', async () => {
    db.doctorAssignment.findFirst.mockResolvedValue({ id: 1 });
    db.appointment.findMany.mockResolvedValue([]);
    await run('42');
    expect(db.doctorAssignment.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { channelId: 6, doctorId: 42 } }));
    const { select, where } = db.appointment.findMany.mock.calls[0][0];
    expect(where).toEqual(expect.objectContaining({ doctorId: 42, checkedIn: true, status: 'confirmed' }));
    expect(Object.keys(select).sort()).toEqual([
      'checkedIn', 'checkedOut', 'date', 'doctor', 'endConsultation', 'endConsultationTime',
      'id', 'patientName', 'postPond', 'status', 'time',
    ]);
    expect(select.doctor).toEqual({ select: { slotDuration: true } });
  });
});
