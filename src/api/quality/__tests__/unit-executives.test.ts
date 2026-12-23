// Unit executives: see their unit's cases, attach evidence, get bells —
// but no status / assign / CAPA decisions (those stay with the HOD).
jest.mock('../../../service/prisma-client', () => ({
  __esModule: true,
  default: {
    user: { findUnique: jest.fn(), findMany: jest.fn(), count: jest.fn() },
    hospitalUnit: { findMany: jest.fn(), findUnique: jest.fn() },
    hospitalUnitExecutive: { findMany: jest.fn(), deleteMany: jest.fn(), createMany: jest.fn() },
    $transaction: jest.fn(),
  },
}));
jest.mock('../../../service/app-audit', () => ({ auditLog: jest.fn(), auditLogSystem: jest.fn() }));
jest.mock('../quality-escalation.cron', () => ({ runQualityEscalationSweep: jest.fn() }));

import prisma from '../../../service/prisma-client';
import { incidentPermissions } from '../../incident/incident.controller';
import { incidentReadScope, complaintReadScope } from '../../_shared/quality-roles';
import { resolveTargetUserIds, targetsError } from '../../../service/quality-escalation';
import { setUnitExecutives } from '../quality-units.controller';

const p = prisma as unknown as {
  user: { findUnique: jest.Mock; findMany: jest.Mock; count: jest.Mock };
  hospitalUnit: { findMany: jest.Mock; findUnique: jest.Mock };
  hospitalUnitExecutive: { findMany: jest.Mock; deleteMany: jest.Mock; createMany: jest.Mock };
  $transaction: jest.Mock;
};

const res = () => {
  const r: any = {};
  r.status = jest.fn(() => r);
  r.json = jest.fn(() => r);
  return r;
};

const UNIT = 7;
/** A plain staff login (not Quality Manager) who heads nothing and is executive of UNIT. */
const asExecutive = () => {
  p.user.findUnique.mockResolvedValue({ role: 'sub_admin', adminType: null, subAdminType: 'Nurse', department: null });
  p.hospitalUnit.findMany.mockResolvedValue([]); // heads no unit
  p.hospitalUnitExecutive.findMany.mockResolvedValue([{ unitId: UNIT }]);
};
const asHod = () => {
  p.user.findUnique.mockResolvedValue({ role: 'doctor', adminType: null, subAdminType: null, department: null });
  p.hospitalUnit.findMany.mockResolvedValue([{ id: UNIT }]);
  p.hospitalUnitExecutive.findMany.mockResolvedValue([]);
};

beforeEach(() => jest.resetAllMocks());

describe('incident permissions for a unit executive', () => {
  it('may attach evidence but not triage, edit CAPA, close or move', async () => {
    asExecutive();
    const perms = await incidentPermissions(5, { unitId: UNIT, status: 'triaged' });
    expect(perms).toEqual({
      canTriage: false, canEditCapa: false, canClose: false, canChangeUnit: false, canTagQi: false,
      canReviewEffectiveness: false, canAttachEvidence: true,
    });
  });

  it('gets nothing on a closed incident or another unit', async () => {
    asExecutive();
    expect((await incidentPermissions(5, { unitId: UNIT, status: 'closed' })).canAttachEvidence).toBe(false);
    asExecutive();
    expect((await incidentPermissions(5, { unitId: 99, status: 'open' })).canAttachEvidence).toBe(false);
  });

  it('leaves the HOD with full investigation rights', async () => {
    asHod();
    const perms = await incidentPermissions(5, { unitId: UNIT, status: 'investigated' });
    expect(perms.canTriage).toBe(true);
    expect(perms.canEditCapa).toBe(true);
    expect(perms.canAttachEvidence).toBe(true);
    expect(perms.canClose).toBe(false);
  });
});

describe('read scope', () => {
  it('lets an executive read every incident and complaint of their unit', async () => {
    asExecutive();
    const inc = await incidentReadScope(5);
    expect(inc?.OR).toEqual(expect.arrayContaining([{ unitId: { in: [UNIT] } }]));
    asExecutive();
    const cmp = await complaintReadScope(5);
    expect(cmp?.OR).toEqual(expect.arrayContaining([{ unitId: { in: [UNIT] } }]));
  });
});

describe('unit_executive escalation target', () => {
  it('is a valid token', () => {
    expect(targetsError('hod,unit_executive')).toBeNull();
  });
  it('resolves to the unit executives, with no Quality fallback when there are none', async () => {
    p.hospitalUnitExecutive.findMany.mockResolvedValue([{ userId: 11 }, { userId: 12 }]);
    expect(await resolveTargetUserIds('unit_executive', UNIT)).toEqual([11, 12]);
    p.hospitalUnitExecutive.findMany.mockResolvedValue([]);
    expect(await resolveTargetUserIds('unit_executive', UNIT)).toEqual([]);
    expect(p.user.findMany).not.toHaveBeenCalled();
  });
});

describe('PUT /quality/units/:id/executives', () => {
  const req = (userIds: unknown, id = String(UNIT)) => ({ params: { id }, body: { userIds }, user: { id: 1 } }) as any;

  it('refuses the HOD or deputy as an executive of the same unit', async () => {
    p.hospitalUnit.findUnique.mockResolvedValue({ id: UNIT, hodUserId: 3, deputyUserId: 4 });
    const r = res();
    await setUnitExecutives(req([3, 20]), r);
    expect(r.status).toHaveBeenCalledWith(400);
    expect(p.$transaction).not.toHaveBeenCalled();
  });

  it('refuses unknown or inactive users and bad input', async () => {
    p.hospitalUnit.findUnique.mockResolvedValue({ id: UNIT, hodUserId: 3, deputyUserId: null });
    p.user.count.mockResolvedValue(1);
    const r = res();
    await setUnitExecutives(req([20, 21]), r);
    expect(r.status).toHaveBeenCalledWith(400);
    const r2 = res();
    await setUnitExecutives(req('20'), r2);
    expect(r2.status).toHaveBeenCalledWith(400);
  });

  it('404s an unknown unit', async () => {
    p.hospitalUnit.findUnique.mockResolvedValue(null);
    const r = res();
    await setUnitExecutives(req([20]), r);
    expect(r.status).toHaveBeenCalledWith(404);
  });

  it('replaces the list in one transaction (duplicates dropped)', async () => {
    p.hospitalUnit.findUnique.mockResolvedValue({ id: UNIT, hodUserId: 3, deputyUserId: null });
    p.user.count.mockResolvedValue(2);
    p.hospitalUnitExecutive.findMany.mockResolvedValue([{ userId: 20 }]);
    p.$transaction.mockResolvedValue([]);
    const r = res();
    await setUnitExecutives(req([20, 21, 21]), r);
    expect(p.$transaction).toHaveBeenCalledTimes(1);
    expect(p.hospitalUnitExecutive.createMany).toHaveBeenCalledWith({ data: [{ unitId: UNIT, userId: 20 }, { unitId: UNIT, userId: 21 }] });
    expect(r.status).toHaveBeenCalledWith(200);
    expect(r.json).toHaveBeenCalledWith({ data: { unitId: UNIT, userIds: [20, 21] } });
  });
});
