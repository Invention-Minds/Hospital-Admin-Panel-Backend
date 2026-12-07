import { Router } from 'express';
import {
  createDoctorNote,
  getAllDoctorNotes,
  getDoctorNotesByPRN,
  updateDoctorNoteByPRNAndDate
} from './history-notes.controller';
import { authenticateToken } from '../../middleware/middleware';
import { requireClinicalActor } from '../../middleware/audit-guard';

const router = Router();

router.post('/', authenticateToken, requireClinicalActor, createDoctorNote); // Add history note
router.get('/', authenticateToken, getAllDoctorNotes); // Get all notes
router.get('/:prn', authenticateToken, getDoctorNotesByPRN); // ?date=YYYY-MM-DD
router.put('/:prn', authenticateToken, requireClinicalActor, updateDoctorNoteByPRNAndDate); // ?date=YYYY-MM-DD

export default router;
