// src/whatsapp/whatsapp.routes.ts

import { Router } from 'express';
import { authenticateToken } from '../../middleware/middleware';
import { optionalAuth } from '../../middleware/optional-auth';
import {  adminDoctorLateLogin, cancelExpiredAppointments, checkAndSendReminders,CornSchedular,doctorAvailability,individualComplete,loginRemainder,markComplete,remainderForAdmin,reminderForServices,scheduleForWaiting,sendAdminMessage,sendDoctorMessage,sendLabReportMessage,sendRadiologyMessage,sendRadioReportMessage,sendServiceWhatsappMessage,sendWhatsAppChatbot,sendWhatsAppFollowUpMessage,sendWhatsAppMessage, timeElevenRemainder, timeNineRemainder, timeThreeRemainder, updateEstimation, waitingTimeMessage } from './whatsapp.controller'; // Ensure this path is correct

const router = Router();

// Staff sends from the admin panel. The Rashtrotthana website used to call /send
// and /send-receive-message anonymously; those patient acknowledgements are now
// sent by the server when the booking is saved, so an anonymous call is answered
// 200 without sending (see the handlers). optionalAuth sets req.user for staff.
router.post('/send', optionalAuth, sendWhatsAppMessage);
router.post('/send-receive-message', optionalAuth, sendWhatsAppChatbot);
router.post('/send-service-message', authenticateToken, sendServiceWhatsappMessage)

// Staff-only sends (admin panel).
// Cloud Scheduler — removed. Its work (checkAndSendReminders + remainderForAdmin
// + reminderForServices) already runs on the internal hourly cron.
// router.post('/run-hourly-task', CornSchedular);
router.post('/remainder', authenticateToken, updateEstimation );
router.post('/send-doctor-message', authenticateToken, sendDoctorMessage)
router.post('/send-radiology-message', authenticateToken, sendRadiologyMessage)
router.post('/send-admin-message', authenticateToken, sendAdminMessage)
router.post('/send-lab-message', authenticateToken, sendLabReportMessage)
router.post('/send-radio-message', authenticateToken, sendRadioReportMessage);
router.post('/send-followup-message', authenticateToken, sendWhatsAppFollowUpMessage);
// router.post('/send-waiting-message', waitingTimeMessage)
router.post('/send-doctor-remainder', authenticateToken, loginRemainder)
router.post('/mark-complete', authenticateToken, individualComplete)
router.post('/send-admin-late', authenticateToken, adminDoctorLateLogin)
// ===== Cloud Scheduler endpoints — REMOVED. Now handled by internal node-cron
// in whatsapp.controller (hourly cancelExpiredAppointments + checkDoctorAvailability,
// per-minute checkPatientWaitingTime). Commenting so an external scheduler can't
// double-trigger the WhatsApp sends. =====
// router.post('/cancel-appointments', doctorAvailability)
// Cloud Scheduler — removed. Their work already runs on internal cron:
//   sendDoctorMessage → 0 21 * * *   |   markComplete(+Radio) → 0 23 & 50 15 * * *
// router.post('/nine-remainder', timeNineRemainder)
// router.post('/timeEleven-remainder', timeElevenRemainder)
// router.post('/timeThree-remainder', timeThreeRemainder)
// router.post('/one-min',scheduleForWaiting)
// router.post('/doctor-avail', doctorAvailability)

export default router;  // Make sure this line is present
