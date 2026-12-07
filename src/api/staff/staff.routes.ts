import express from 'express';
import { authenticateToken } from '../../middleware/middleware';
import { requireClinicalActor } from '../../middleware/audit-guard';
import { requireRole } from '../../middleware/require-role';
import {
  listNurses,
  createNurse,
  updateNurse,
  deactivateNurse,
  resetNursePassword,
  syncToOtStaff,
} from './nurse-staff.controller';

const router = express.Router();

// Phase 9.10 — Nurse / clinical-staff admin. Writes (create, edit, deactivate,
// reset password) are user management: admin / super_admin only — the page is
// super_admin-only in the UI, but any logged-in user could call these.
const staffAdmin = requireRole({ roles: ['admin'] });
router.get('/nurses', authenticateToken, listNurses);
router.post('/nurses', authenticateToken, requireClinicalActor, staffAdmin, createNurse);
router.patch('/nurses/:id', authenticateToken, requireClinicalActor, staffAdmin, updateNurse);
router.patch('/nurses/:id/deactivate', authenticateToken, requireClinicalActor, staffAdmin, deactivateNurse);
router.post('/nurses/:id/reset-password', authenticateToken, requireClinicalActor, staffAdmin, resetNursePassword);
router.post('/nurses/:id/sync-ot', authenticateToken, requireClinicalActor, staffAdmin, syncToOtStaff);

export default router;
