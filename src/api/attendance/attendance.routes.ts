import { Router } from 'express';
import {
  getTodayAttendance,
  markDoctorArrived,
  unmarkDoctorArrived,
  endDoctorConsultation,
} from './attendance.controller';
import { authenticateToken } from '../../middleware/middleware';

const router = Router();

router.get('/today', authenticateToken, getTodayAttendance);
router.post('/mark', authenticateToken, markDoctorArrived);
router.post('/unmark', authenticateToken, unmarkDoctorArrived);
router.post('/end', authenticateToken, endDoctorConsultation);

export default router;
