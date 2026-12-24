import express from 'express';
import {
  createCallbackRequest,
  getAllCallbackRequests,
  addCallbackNote,
  markCallbackHandled,
  cancelCallbackRequest
} from './callback.controller'
import { authenticateToken } from '../../middleware/middleware';
import { rateLimit, clientIp } from '../../middleware/rate-limit';

const router = express.Router();

// Per-IP cap on the public form so a bot can't flood the callback list
// (the global 600/min limit alone allowed thousands an hour).
const publicCallbackLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  mode: 'all',
  keyGenerator: (req) => `callback-public|${clientIp(req)}`,
  message: 'Too many callback requests from this device. Please try again later or call the hospital.',
});

/**
 * PUBLIC (Website) — patient callback request form, no auth by design.
 */
router.post('/', publicCallbackLimiter, createCallbackRequest);

/**
 * ADMIN — staff view/handle callback requests. JWT required.
 */
router.get('/', authenticateToken, getAllCallbackRequests);
router.patch('/:id/note', authenticateToken, addCallbackNote);
router.patch('/:id/handle', authenticateToken, markCallbackHandled);
router.patch('/:id/cancel', authenticateToken, cancelCallbackRequest);

export default router;
