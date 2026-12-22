import { Router } from 'express';
import { authenticateToken } from '../../middleware/middleware';
import { requireClinicalActor } from '../../middleware/audit-guard';
import { requireDoctor } from '../../middleware/require-doctor';
import {
  approveMany,
  approveOrder,
  enterErOrder,
  enterIpdOrder,
  listDoctors,
  myApprovalCount,
  myApprovals,
  myEntries,
  patientOrders,
  rejectOrder,
} from './nurse-orders.controller';

// Medicines entered by nurses for doctors, and the doctors' approvals.
const router = Router();

// Nurse side (the controller checks the nurse role and ward).
router.get('/doctors', authenticateToken, listDoctors);
router.post('/ipd/:admissionId', authenticateToken, requireClinicalActor, enterIpdOrder);
router.post('/er/:emergencyId', authenticateToken, requireClinicalActor, enterErOrder);
router.get('/entered', authenticateToken, myEntries);
router.get('/patient', authenticateToken, patientOrders);

// Doctor side.
router.get('/approvals', authenticateToken, requireDoctor, myApprovals);
router.get('/approvals/count', authenticateToken, myApprovalCount);
router.post('/approve-many', authenticateToken, requireDoctor, requireClinicalActor, approveMany);
router.post('/:id/approve', authenticateToken, requireDoctor, requireClinicalActor, approveOrder);
router.post('/:id/reject', authenticateToken, requireDoctor, requireClinicalActor, rejectOrder);

export default router;
