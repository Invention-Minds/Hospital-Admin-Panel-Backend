// GET /api/quality/units/mine — the caller's own unit seats (drives the web Audits link).
jest.mock('../../../service/prisma-client', () => ({
  __esModule: true,
  default: {
    hospitalUnit: { findMany: jest.fn() },
    hospitalUnitExecutive: { findMany: jest.fn() },
  },
}));
jest.mock('../../../service/app-audit', () => ({ auditLog: jest.fn(), auditLogSystem: jest.fn() }));
jest.mock('../quality-escalation.cron', () => ({ runQualityEscalationSweep: jest.fn() }));

import prisma from '../../../service/prisma-client';
import { myUnits } from '../quality-units.controller';

const p = prisma as unknown as {
  hospitalUnit: { findMany: jest.Mock };
  hospitalUnitExecutive: { findMany: jest.Mock };
};

const call = async (userId?: number) => {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  await myUnits({ user: userId ? { id: userId } : undefined } as any, res);
  return res.json.mock.calls[0][0].data;
};

beforeEach(() => jest.clearAllMocks());

describe('myUnits', () => {
  it('HOD of a unit is on a unit', async () => {
    p.hospitalUnit.findMany.mockResolvedValue([{ id: 3 }]);
    p.hospitalUnitExecutive.findMany.mockResolvedValue([]);
    expect(await call(9)).toEqual({ hodUnitIds: [3], executiveUnitIds: [], onUnit: true });
    expect(p.hospitalUnit.findMany.mock.calls[0][0].where).toEqual({ isActive: true, OR: [{ hodUserId: 9 }, { deputyUserId: 9 }] });
  });

  it('executive of a unit is on a unit', async () => {
    p.hospitalUnit.findMany.mockResolvedValue([]);
    p.hospitalUnitExecutive.findMany.mockResolvedValue([{ unitId: 4 }]);
    expect(await call(9)).toEqual({ hodUnitIds: [], executiveUnitIds: [4], onUnit: true });
  });

  it('someone with no seat is not', async () => {
    p.hospitalUnit.findMany.mockResolvedValue([]);
    p.hospitalUnitExecutive.findMany.mockResolvedValue([]);
    expect(await call(9)).toEqual({ hodUnitIds: [], executiveUnitIds: [], onUnit: false });
  });

  it('no signed-in user gets nothing and runs no query', async () => {
    expect(await call()).toEqual({ hodUnitIds: [], executiveUnitIds: [], onUnit: false });
    expect(p.hospitalUnit.findMany).not.toHaveBeenCalled();
  });
});
