import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import {
  createOpdAssessment,
  getOpdAssessmentById,
  updateOpdAssessment,
  deleteOpdAssessment,
  admitToIpd,
  referForAdmission,
  aiDraftOpd,
  getOpdFollowUps,
} from './opd.controller';
import {
  getMyOpdQueue,
  getMyConsultation,
  startMyConsultation,
  finishMyConsultation,
  saveMyAssessment,
  sendMyNotes,
  getMyEstimates,
  signMyPrescription,
  updateMyPrescription,
} from './doctor-opd-mobile.controller';
import { deleteMyScan, getMyScan, getVisitScan, listMyScans, listVisitScans, uploadMyScans } from './opd-scans.controller';
import { MAX_PAGE_BYTES, MAX_PAGES_PER_UPLOAD } from './opd-scans';
import { authenticateToken } from '../../middleware/middleware';
import { requireDoctor } from '../../middleware/require-doctor';
import { requireClinicalActor } from '../../middleware/audit-guard';

const router = Router();

// Photos of the handwritten note sheet: held in memory only until written to private storage.
const scanUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_PAGE_BYTES, files: MAX_PAGES_PER_UPLOAD } }).array('pages', MAX_PAGES_PER_UPLOAD);
const receiveScans = (req: Request, res: Response, next: NextFunction) =>
  scanUpload(req, res, (err: unknown) => {
    if (!err) return next();
    const tooBig = err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE';
    const tooMany = err instanceof multer.MulterError && (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE');
    res.status(400).json({
      error: tooBig ? 'A page is too large (15 MB at most).' : tooMany ? `Upload up to ${MAX_PAGES_PER_UPLOAD} pages at a time.` : 'Could not read the upload.',
    });
  });

// Phase 9.21 — AI auto-fill of a note template from dictation
router.post('/ai-draft', authenticateToken, requireClinicalActor, aiDraftOpd);

// Doctor mobile app — the logged-in doctor's OPD day. Registered before '/:id'
// so 'my-queue' is not captured as an assessment id.
router.get('/my-queue', authenticateToken, requireDoctor, getMyOpdQueue);
router.get('/my-estimates', authenticateToken, requireDoctor, getMyEstimates);
router.get('/my-queue/:appointmentId', authenticateToken, requireDoctor, getMyConsultation);
router.post('/my-queue/:appointmentId/start', authenticateToken, requireDoctor, requireClinicalActor, startMyConsultation);
router.post('/my-queue/:appointmentId/finish', authenticateToken, requireDoctor, requireClinicalActor, finishMyConsultation);
router.put('/my-queue/:appointmentId/assessment', authenticateToken, requireDoctor, requireClinicalActor, saveMyAssessment);
router.post('/my-queue/:appointmentId/send-notes', authenticateToken, requireDoctor, requireClinicalActor, sendMyNotes);
router.post('/my-queue/:appointmentId/prescription', authenticateToken, requireDoctor, requireClinicalActor, signMyPrescription);
router.put('/my-queue/:appointmentId/prescription/:prescriptionId', authenticateToken, requireDoctor, requireClinicalActor, updateMyPrescription);
router.get('/my-queue/:appointmentId/scans', authenticateToken, requireDoctor, listMyScans);
router.post('/my-queue/:appointmentId/scans', authenticateToken, requireDoctor, requireClinicalActor, receiveScans, uploadMyScans);
router.get('/my-queue/:appointmentId/scans/:pageId', authenticateToken, requireDoctor, getMyScan);
router.delete('/my-queue/:appointmentId/scans/:pageId', authenticateToken, requireDoctor, requireClinicalActor, deleteMyScan);
// Web OPD note: view the scanned pages (read-only; uploads stay in the app).
router.get('/visit/:appointmentId/scans', authenticateToken, listVisitScans);
router.get('/visit/:appointmentId/scans/:pageId', authenticateToken, getVisitScan);

router.post('/', authenticateToken, requireClinicalActor, createOpdAssessment);
// Follow-up chosen on each appointment's OPD note (Today's list label). Before /:id.
router.get('/follow-ups', authenticateToken, getOpdFollowUps);
router.get('/:id', authenticateToken, getOpdAssessmentById);
router.put('/:id', authenticateToken, requireClinicalActor, updateOpdAssessment);
router.delete('/:id', authenticateToken, requireClinicalActor, deleteOpdAssessment);
router.get('/by-appointment/:appointmentId', authenticateToken, getOpdAssessmentById);
router.post('/admit-to-ipd', authenticateToken, requireClinicalActor, admitToIpd);
router.post('/refer-for-admission', authenticateToken, requireClinicalActor, referForAdmission);

export default router;
