import express from 'express';
import { authenticateToken } from '../../middleware/middleware';
import { requireClinicalActor } from '../../middleware/audit-guard';
import {
  getMe, getDashboard, listCases, getCase, updateCase, generateCase, finalizeCase, dismissCase, reopenCase,
  listUnlinkedVisits, createCase, getAccess, searchUsers, setResearchDoctor, setCommitteeMember,
} from './research-case.controller';

const router = express.Router();

router.get('/me', authenticateToken, getMe);
router.get('/dashboard', authenticateToken, getDashboard);
router.get('/cases', authenticateToken, listCases);
router.post('/cases', authenticateToken, requireClinicalActor, createCase);
router.get('/cases/:id', authenticateToken, getCase);
router.put('/cases/:id', authenticateToken, requireClinicalActor, updateCase);
router.post('/cases/:id/generate', authenticateToken, requireClinicalActor, generateCase);
router.post('/cases/:id/finalize', authenticateToken, requireClinicalActor, finalizeCase);
router.post('/cases/:id/dismiss', authenticateToken, requireClinicalActor, dismissCase);
router.post('/cases/:id/reopen', authenticateToken, requireClinicalActor, reopenCase);
router.get('/visits', authenticateToken, listUnlinkedVisits);

router.get('/access', authenticateToken, getAccess);
router.get('/access/users', authenticateToken, searchUsers);
router.put('/access/doctor/:id', authenticateToken, requireClinicalActor, setResearchDoctor);
router.put('/access/user/:id', authenticateToken, requireClinicalActor, setCommitteeMember);

export default router;
