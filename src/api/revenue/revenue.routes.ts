import express from 'express';
import { authenticateToken } from '../../middleware/middleware';
import { verifyWebhookSecret } from '../../middleware/webhook-secret';
import {
  paymentWebhook,
  markPaid,
  getRevenueReport,
  recomputeRollup,
} from './revenue.controller';

const router = express.Router();

// Reports — any authenticated user with management visibility (refine with role gate later).
router.get('/', authenticateToken, getRevenueReport);

// Manual cash-counter mark-paid.
router.post('/payment/mark-paid', authenticateToken, markPaid);

// HMIS payment webhook — same shared secret as the other HMIS webhooks
// (X-Webhook-Secret header, HMIS_WEBHOOK_SECRET env). It was open, letting
// anyone mark any appointment as paid.
router.post('/payment/webhook', verifyWebhookSecret('HMIS_WEBHOOK_SECRET'), paymentWebhook);

// Manual recompute (also called by the nightly cron — see revenue.cron.ts).
router.post('/recompute', authenticateToken, recomputeRollup);

export default router;
