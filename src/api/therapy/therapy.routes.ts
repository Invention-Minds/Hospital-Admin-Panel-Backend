import { Router } from "express";
import {
  createTherapy,
  getAllTherapies,
  getTherapyById,
  updateTherapy,
  deleteTherapy,
  createTherapyAppointment,
  getAllTherapyAppointments,
  checkInTherapyAppointment,
  createTherapist,
  getAllTherapists,
  getTherapistById,
  updateTherapist,
  deleteTherapist,
  getAyurvedaDoctors,
  getTherapyScheduleByDate,
  getConfirmedAppointments,
  getCancelledAppointments,
  getCompletedAppointments,
  updateTherapyAppointment,
  cancelTherapyAppointment,
  lockTherapyAppointment,
  unlockTherapyAppointment,
  updateTherapyProgress,
  getTodayCheckedInTherapiesByTherapist,
  getTodayConfirmedTherapies,
} from "./therapy.controller";
import {
  getTherapistAvailability,
  addTherapistUnavailableDates,
  getTherapistUnavailableDates,
  markTherapistDatesAvailable,
  addTherapistUnavailableSlots,
  getTherapistUnavailableSlots,
} from "./therapist-availability.controller";
import {
  createTherapyCourse,
  getTherapyCourses,
  getTherapyCourseById,
  previewCourseReschedule,
  applyCourseReschedule,
  cancelTherapyCourse,
  getPlannedDaysByDate,
} from "./therapy-course.controller";
import { authenticateToken } from "../../middleware/middleware";

const router = Router();

// Public: booking + availability lookups (kept open for website booking).
// Staff only — the admin panel is the only caller (the website has no therapy booking).
router.post("/", authenticateToken, createTherapyAppointment);
router.get("/ayurveda-doctors", getAyurvedaDoctors);
router.get("/availability", getTherapistAvailability);
router.get("/unavailable-dates", getTherapistUnavailableDates);
router.get("/therapist/:therapistId/unavailable-slots", getTherapistUnavailableSlots);

// Everything else is staff-only.
router.get("/", authenticateToken, getAllTherapyAppointments);
router.patch("/checkin/:id", authenticateToken, checkInTherapyAppointment);
router.get("/schedule/:date", authenticateToken, getTherapyScheduleByDate);

// Therapist availability (blocks-only model)
router.post("/unavailable-dates", authenticateToken, addTherapistUnavailableDates);
router.post("/unavailable-slots", authenticateToken, addTherapistUnavailableSlots);
router.patch("/therapist/:therapistId/mark-available", authenticateToken, markTherapistDatesAvailable);

// Multi-day therapy courses
router.get("/planned-days", authenticateToken, getPlannedDaysByDate);
router.post("/courses", authenticateToken, createTherapyCourse);
router.get("/courses", authenticateToken, getTherapyCourses);
router.post("/courses/:id/reschedule-preview", authenticateToken, previewCourseReschedule);
router.post("/courses/:id/reschedule", authenticateToken, applyCourseReschedule);
router.patch("/courses/:id/cancel", authenticateToken, cancelTherapyCourse);
router.get("/courses/:id", authenticateToken, getTherapyCourseById);
router.get('/confirmed', authenticateToken, getConfirmedAppointments);
router.get('/cancelled', authenticateToken, getCancelledAppointments);
router.get('/completed', authenticateToken, getCompletedAppointments);
router.patch("/cancel/:id", authenticateToken, cancelTherapyAppointment);
router.patch("/lock/:id", authenticateToken, lockTherapyAppointment);
router.patch("/unlock/:id", authenticateToken, unlockTherapyAppointment);
router.get("/today-confirmed/:therapistId", authenticateToken, getTodayCheckedInTherapiesByTherapist);
router.get('/today-checkedin', authenticateToken, getTodayConfirmedTherapies)
router.patch("/progress/:id", authenticateToken, updateTherapyProgress);
router.put("/:id", authenticateToken, updateTherapyAppointment);


router.post("/therapy", authenticateToken, createTherapy);
router.get("/therapy", authenticateToken, getAllTherapies);
router.get("/therapy/:id", authenticateToken, getTherapyById);
router.put("/therapy/:id", authenticateToken, updateTherapy);
router.delete("/therapy/:id", authenticateToken, deleteTherapy);


router.post("/therapist", authenticateToken, createTherapist);
router.get("/therapist", authenticateToken, getAllTherapists);
router.get("/therapist/:id", authenticateToken, getTherapistById);
router.put("/therapist/:id", authenticateToken, updateTherapist);
router.delete("/therapist/:id", authenticateToken, deleteTherapist);

export default router;






