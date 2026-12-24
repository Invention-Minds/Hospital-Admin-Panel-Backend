// Medical Superintendent / Director / CEO see what Management sees: the Quality
// dashboards, feedback analytics and the management dashboard (web + app).
jest.mock('../../../service/prisma-client', () => ({
  __esModule: true,
  default: { user: { findUnique: jest.fn() } },
}));

import prisma from '../../../service/prisma-client';
import { requireQualityViewer, requireFeedbackViewer, requireQualityTeam } from '../../_shared/quality-roles';
import { requireRole } from '../../../middleware/require-role';
import { MANAGEMENT_ADMIN_TYPES } from '../../dashboard/management-mobile.controller';

const findUnique = (prisma as unknown as { user: { findUnique: jest.Mock } }).user.findUnique;

const run = async (guard: ReturnType<typeof requireRole>, adminType: string) => {
  findUnique.mockResolvedValue({ role: 'admin', adminType, subAdminType: null, employeeId: null });
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  const next = jest.fn();
  await guard({ user: { id: 5 } } as any, res, next);
  return next.mock.calls.length === 1;
};

const managementDashboard = requireRole({ adminTypes: MANAGEMENT_ADMIN_TYPES });
const EXECUTIVES = ['Medical Superintendent', 'Medical Director', 'CEO'];

describe('executive admins get Management access', () => {
  it.each(EXECUTIVES)('%s opens the Quality dashboards, feedback analytics and management dashboard', async (type) => {
    expect(await run(requireQualityViewer, type)).toBe(true);
    expect(await run(requireFeedbackViewer, type)).toBe(true);
    expect(await run(managementDashboard, type)).toBe(true);
  });

  it.each(EXECUTIVES)('%s still cannot edit Quality settings', async (type) => {
    expect(await run(requireQualityTeam, type)).toBe(false);
  });

  it('Management keeps its access; other admin types stay out of the management dashboard', async () => {
    expect(await run(managementDashboard, 'Management')).toBe(true);
    expect(await run(requireQualityViewer, 'Management')).toBe(true);
    expect(await run(managementDashboard, 'IT Manager')).toBe(false);
    expect(await run(requireQualityViewer, 'IT Manager')).toBe(false);
  });
});
