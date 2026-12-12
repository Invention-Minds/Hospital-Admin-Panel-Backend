import { Router } from 'express';
import {
    createAppointment, getAppointments, updateAppointment, deleteAppointment, getTotalAppointments,
    getPendingAppointments, getAppointmentsByUser, getDoctorReport, lockAppointment, unlockAppointment, scheduleCompletion,registerForUpdates,checkInAppointment,
    getAppointmentsBySlot,
    getAllNotifications,
    deleteNotification,
    updateExtraWaitingTime,
    bulkUpdateAppointments,
    bulkUpdateAccepted,
    bulkUpdateCancel,
    getAppointmentByServiceId,
    createNewAppointment,
    getCheckinAppointments,
    todayCheckedInAppointments,
    confirmedAppointments,
    cancelledAppointments,
    completedAppointments,
    PendingAppointments,
    getTransferAppointments,
    getReferredAppointments,
    getFollowUpAppointments,
    pastConsultations,
    futureConsultations,
    confirmedMhc,
    mhcReportAppointment,
    opdRequestWise,
    opdTimeWise,
    opdTypeWise,
    opdStatusWise,
    prnWiseAppointment,
    opdGenderWise,
    checkedOutAppointments,
    getDoctorTodayReport,
    getAppointmentById,
    getCheckedInAppointmentsByDateRange,
    broadcastConsultationStart,
    consultationSummary,
    sendVisitSummary,
    getVisitSummaryPdf,
    getAppointmentHistory,
    getAppointmentEventReport,
    getAppointmentEventSummary,
    undoCheckIn
} from './appointment.controller';
import { authenticateToken } from '../../middleware/middleware';
import { optionalAuth } from '../../middleware/optional-auth';
import { requireRole } from '../../middleware/require-role';
import { requireClinicalActor } from '../../middleware/audit-guard';
import { requireDownloadGrant } from '../../middleware/require-download-grant';

const router = Router();
// SSE stays public for now — the browser EventSource API cannot send an
// Authorization header. Needs a short-lived stream ticket (follow-up).
router.get('/updates', registerForUpdates);
router.post('/notify-consultation-start', authenticateToken, broadcastConsultationStart);
// Stays public — anonymous website/chatbot booking. optionalAuth only decodes a
// token when one is sent (the admin panel always does), so a staff booking is
// attributed to that user. Without a token createAppointment only accepts a
// 'pending' request and sends the patient acknowledgement itself.
router.post('/', optionalAuth, createAppointment);
// Bulk create — no website or app caller; staff only.
router.post('/new', authenticateToken, createNewAppointment);
// Sends a clinical document to the patient — needs an identified actor for the
// audit row that records every send.
router.post('/send-visit-summary', authenticateToken, requireClinicalActor, sendVisitSummary);
router.put('/bulk-updates-accept', authenticateToken, bulkUpdateAccepted);
router.get('/', authenticateToken, getAppointments);
router.put('/bulk-cancel', authenticateToken, bulkUpdateCancel)
router.put('/bulk-update', authenticateToken, bulkUpdateAppointments);
router.put('/:id', authenticateToken, updateAppointment);
router.delete('/:id', authenticateToken, deleteAppointment);
router.get('/total', authenticateToken, getTotalAppointments);
router.get('/check-in', authenticateToken, getCheckinAppointments);
router.get('/opd-requestVia', authenticateToken, opdRequestWise);
router.get('/opd-time',authenticateToken, opdTimeWise);
router.get('/opd-type',authenticateToken, opdTypeWise);
router.get('/opd-status',authenticateToken, opdStatusWise);
router.get('/prn-wise',authenticateToken, prnWiseAppointment);
router.get('/opd-gender',authenticateToken, opdGenderWise)
router.get('/today-checkin', authenticateToken, todayCheckedInAppointments);
router.get('/consultation-summary', authenticateToken, consultationSummary);
router.get('/confirmed-appts', authenticateToken, confirmedAppointments);
router.get('/cancelled-appts', authenticateToken, cancelledAppointments);
router.get('/completed-appts', authenticateToken, completedAppointments);
router.get('/pending-appts', authenticateToken, PendingAppointments);
router.get('/transfer-appts',authenticateToken, getTransferAppointments);
router.get('/referred-appts',authenticateToken, getReferredAppointments);
router.get('/followup-appts',authenticateToken, getFollowUpAppointments);
router.get('/past-consultations',authenticateToken, pastConsultations);
router.get('/future-consultations', authenticateToken, futureConsultations);
router.get('/mhc-report-appts', authenticateToken, mhcReportAppointment);
router.get('/get-checkedOut', authenticateToken, checkedOutAppointments)
router.get('/pending', authenticateToken, getPendingAppointments);
router.get('/checkin-reports', authenticateToken, getCheckedInAppointmentsByDateRange);
router.get('/mhc-appts',authenticateToken, confirmedMhc);
router.get('/by-user', authenticateToken, getAppointmentsByUser);
router.get('/by-doctor', authenticateToken, getDoctorReport);
router.get('/by-doctor-today', authenticateToken, getDoctorTodayReport);
router.get('/slotsbyappointments',authenticateToken,getAppointmentsBySlot)
router.get('/appts-by-serviceId', authenticateToken, getAppointmentByServiceId)
router.put('/:id/lock', authenticateToken, lockAppointment);
router.put('/:id/unlock', authenticateToken, unlockAppointment);
router.put('/:id/schedule-completion', authenticateToken, scheduleCompletion);
router.put('/:id/checkin', authenticateToken, checkInAppointment);
// Correction for a check-in on the wrong appointment. Reception (sub_admin)
// and admin can both do it; super_admin passes by default. Doctors cannot.
router.put('/:id/undo-checkin', authenticateToken, requireRole({ roles: ['admin', 'sub_admin'] }), undoCheckIn);
router.put('/:id/waitingTime', authenticateToken, updateExtraWaitingTime);
router.get('/notifications', authenticateToken, getAllNotifications);
router.delete('/notifications/:id', authenticateToken, deleteNotification);
// Lifecycle trail. All must stay ABOVE the catch-all '/:appointmentId'.
router.post('/event-summary', authenticateToken, getAppointmentEventSummary);
router.get('/reschedule-report', authenticateToken, getAppointmentEventReport);
router.get('/:id/history', authenticateToken, getAppointmentHistory);
// Print icon's visit summary — same PDF as "Send on WhatsApp"; download OTP + reason.
router.get('/:id/visit-summary-pdf', authenticateToken, requireDownloadGrant, getVisitSummaryPdf);
router.get('/:appointmentId', authenticateToken, getAppointmentById);



export default router;
