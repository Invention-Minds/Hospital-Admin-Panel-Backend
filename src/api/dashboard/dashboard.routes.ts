import { Router } from 'express';
import { authenticateToken } from '../../middleware/middleware';
import { getDoctorDashboardSummary } from './dashboard.controller';
import { getManagementSummary } from './management.controller';
import { getManagementDetails } from './management-details.controller';
import { getManagementMobile, MANAGEMENT_ADMIN_TYPES } from './management-mobile.controller';
import { requireRole } from '../../middleware/require-role';
import { getFrontDeskSummary } from './frontdesk.controller';
import { getNurseSummary } from './nurse.controller';
import { getNursingSuperintendentSummary } from './nursing-super.controller';

const router = Router();

router.get('/doctor/summary', authenticateToken, getDoctorDashboardSummary);
// Management dashboard (web + app): admins of type Management, and super admins.
const management = requireRole({ adminTypes: MANAGEMENT_ADMIN_TYPES });
router.get('/management/summary', authenticateToken, management, getManagementSummary);
router.get('/management/details', authenticateToken, management, getManagementDetails);
router.get('/management/mobile', authenticateToken, management, getManagementMobile);
router.get('/frontdesk/summary', authenticateToken, getFrontDeskSummary);
router.get('/nurse/summary', authenticateToken, getNurseSummary);
router.get('/nursing-superintendent/summary', authenticateToken, getNursingSuperintendentSummary);

export default router;
