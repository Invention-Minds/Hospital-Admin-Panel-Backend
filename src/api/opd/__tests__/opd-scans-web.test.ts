// Web panel: read-only view of the scanned OPD note pages.
jest.mock('../../../service/prisma-client', () => ({
  __esModule: true,
  default: { appointment: { findUnique: jest.fn() }, user: { findUnique: jest.fn() } },
}));
jest.mock('../../../service/app-audit', () => ({ auditLog: jest.fn() }));
jest.mock('../opd-scans', () => ({
  listScans: jest.fn(() => [{ id: 'p1.jpg', bytes: 10, uploadedAt: '2026-12-21T08:00:00.000Z' }]),
  scanFile: jest.fn(() => null),
  saveScan: jest.fn(),
  deleteScan: jest.fn(),
  MAX_PAGES_PER_VISIT: 30,
}));
jest.mock('../doctor-opd-mobile.controller', () => ({ loadOwnAppointment: jest.fn() }));

import prisma from '../../../service/prisma-client';
import { auditLog } from '../../../service/app-audit';
import { canViewVisitScans, getVisitScan, listVisitScans } from '../opd-scans.controller';

const res = () => {
  const r: any = {};
  r.status = jest.fn(() => r);
  r.json = jest.fn(() => r);
  r.set = jest.fn(() => r);
  r.type = jest.fn(() => r);
  r.send = jest.fn(() => r);
  return r;
};
// The real session token carries only { id, username } — never the role — so
// the role lives in the mocked User row, exactly as in production.
const req = (role: string | undefined, appointmentId = '8301', pageId?: string) => {
  (prisma.user.findUnique as jest.Mock).mockResolvedValue(role ? { role } : null);
  return { user: role ? { id: 1, username: 'u1' } : undefined, params: { appointmentId, pageId }, query: {} } as any;
};

beforeEach(() => jest.clearAllMocks());

describe('web view of scanned OPD pages', () => {
  it('lets doctors and super admins view, nobody else', () => {
    expect(canViewVisitScans('doctor')).toBe(true);
    expect(canViewVisitScans('super_admin')).toBe(true);
    for (const r of ['admin', 'sub_admin', 'nurse', '', undefined, null]) expect(canViewVisitScans(r)).toBe(false);
  });

  it('refuses a nurse or admin with 403 before touching the visit', async () => {
    for (const role of ['sub_admin', 'admin']) {
      const r = res();
      await listVisitScans(req(role), r);
      expect(r.status).toHaveBeenCalledWith(403);
    }
    expect(prisma.appointment.findUnique).not.toHaveBeenCalled();
  });

  it('reads the role from the database, not the token', async () => {
    (prisma.appointment.findUnique as jest.Mock).mockResolvedValue({ id: 8301 });
    const r = res();
    await listVisitScans(req('doctor'), r);
    expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { id: 1 }, select: { role: true } });
    expect(r.status).toHaveBeenCalledWith(200);
  });

  it('refuses a request with no signed-in user', async () => {
    const r = res();
    await listVisitScans(req(undefined), r);
    expect(r.status).toHaveBeenCalledWith(403);
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it('lists the pages for any doctor and audits the view', async () => {
    (prisma.appointment.findUnique as jest.Mock).mockResolvedValue({ id: 8301 });
    const r = res();
    await listVisitScans(req('doctor'), r);
    expect(r.status).toHaveBeenCalledWith(200);
    expect(r.json).toHaveBeenCalledWith({ data: [expect.objectContaining({ id: 'p1.jpg' })] });
    expect(auditLog).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'VIEW', entityId: 8301, payload: expect.objectContaining({ via: 'web' }) }));
  });

  it('404s an unknown visit and 400s a bad id', async () => {
    (prisma.appointment.findUnique as jest.Mock).mockResolvedValue(null);
    const r = res();
    await listVisitScans(req('doctor', '999'), r);
    expect(r.status).toHaveBeenCalledWith(404);
    const r2 = res();
    await listVisitScans(req('doctor', 'abc'), r2);
    expect(r2.status).toHaveBeenCalledWith(400);
  });

  it('404s a page that is not in the visit', async () => {
    (prisma.appointment.findUnique as jest.Mock).mockResolvedValue({ id: 8301 });
    const r = res();
    await getVisitScan(req('doctor', '8301', '../x.jpg'), r);
    expect(r.status).toHaveBeenCalledWith(404);
  });
});
