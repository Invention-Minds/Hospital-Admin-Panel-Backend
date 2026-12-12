// src/whatsapp/whatsapp.routes.ts

import { Router } from 'express';
import {  sendOtpSmsNettyfish, sendSMS, sendSMSChatbot, sendSMSforHealthCheckup, sendSMSforRadiology } from './sms.controller'; // Ensure this path is correct
import { rateLimit } from '../../middleware/rate-limit';
import { authenticateToken } from '../../middleware/middleware';
import { optionalAuth } from '../../middleware/optional-auth';

const router = Router();

// OTP send stays public (pre-auth login flow) but is rate-limited per IP+phone
// to stop SMS flooding/abuse. Counts every request, not just failures.
const otpLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 5, mode: 'all' });

// /send-sms: staff (admin panel). Anonymous calls from an old website build get a
// 200 without sending — POST /appointments sends the acknowledgement now.
router.post('/send-sms', optionalAuth, sendSMS);
// /sms-chatbot: anonymous may only send an OTP (validated + limited in the handler).
router.post('/sms-chatbot', optionalAuth, sendSMSChatbot);
// Admin panel only.
router.post('/send-sms-package', authenticateToken, sendSMSforHealthCheckup);
router.post('/send-sms-radiology', authenticateToken, sendSMSforRadiology);
router.post('/send-otp-vasavi', otpLimiter, sendOtpSmsNettyfish )


export default router;  // Make sure this line is present
