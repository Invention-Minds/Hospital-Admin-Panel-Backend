import { Router } from 'express';

import { createDoctor, getDoctors, getDoctorById, updateDoctor, updateDoctorUserId, deleteDoctor, getDoctorAvailability, getBookedSlots, addBookedSlot, addUnavailableDates, getUnavailableDates, getAvailableDoctors, getAvailableDoctorsCount, getUnavailableSlots, markDatesAsAvailable,addUnavailableSlots, cancelBookedSlot, getUnavailableSlotsByDate, updateBookedSlot , getFutureBookedSlots, addExtraSlot, getExtraSlots, getFutureBookedSlotsBoth, getDoctorDetails, getDoctorDetailsPaged, getDoctorByUserId, updateRoomNo, addUnavailableDatesBulk, getBulkFutureBookedSlots, getAllDoctorWithDepartment, getFourDoctors, getDoctorsWithDeActive, getAllDeActiveDoctors, uploadDoctorSignature, deactivateDoctor, activateDoctor} from './doctor.controller';
import {authenticateToken} from './../../middleware/middleware'
import { optionalAuth } from '../../middleware/optional-auth';
import { publicDoctorView } from '../../middleware/public-doctor-view';
import { get } from 'http';
import { getDoctorChangeLog } from './doctor-change-log';
const router = Router();

// Public doctor reads (website/chatbot): anonymous callers get no phone/email/KMC
// and only future booked slots; staff (token) get everything.
const publicView = [optionalAuth, publicDoctorView];

// Doctor Updates page — who changed which doctor, and when. Must stay above '/:id'.
router.get('/change-log', authenticateToken, getDoctorChangeLog);



// Define routes for doctors
router.post('/',authenticateToken, createDoctor);  // Changed from '/doctors' to '/'
router.get('/active-doctors', ...publicView, getDoctors); // New endpoint for active doctors
router.get('/', ...publicView, getDoctorsWithDeActive);  
router.get('/inactive-doctors', ...publicView, getAllDeActiveDoctors)
router.get('/top-doctors', ...publicView, getFourDoctors);
router.get('/get-doctor-details',authenticateToken,getDoctorDetails)
router.get('/get-doctor-details-paged',authenticateToken,getDoctorDetailsPaged)
router.get('/availability',getDoctorAvailability);
router.get('/booked-slots',getBookedSlots);
router.post('/booked-slots',authenticateToken, addBookedSlot);
router.post('/cancel-booked-slot', authenticateToken, cancelBookedSlot);
router.post('/unavailable-dates',authenticateToken, addUnavailableDates); // New endpoint for adding unavailable dates
router.post('/add-unavailable-dates', authenticateToken, addUnavailableDatesBulk);
router.get('/unavailable-dates', getUnavailableDates); // New endpoint for getting unavailable dates
router.get('/:id/unavailableSlots', getUnavailableSlots);
router.get('/unavailableSlotsbyDate/:docId/:date', getUnavailableSlotsByDate);
router.get('/docbydept', ...publicView, getAllDoctorWithDepartment)
router.post('/mark-complete', authenticateToken, updateBookedSlot);
router.get('/futureBookedSlots', getFutureBookedSlotsBoth);
router.get('/futureslotsForSlotDuration',getFutureBookedSlots);
router.post('/bulk-future-slots', authenticateToken, getBulkFutureBookedSlots);

router.get('/get-doctor-by-userId/:userId', authenticateToken, getDoctorByUserId)

// POST: Add unavailable slots for a specific doctor
router.post('/unavailableSlots', authenticateToken, addUnavailableSlots);// New endpoint for getting unavailable slots
router.patch('/:doctorId/mark-available', authenticateToken, markDatesAsAvailable);
router.get('/:id', ...publicView, async (req, res) => {
  await getDoctorById(req, res);  // Awaiting to ensure proper response flow
});
router.patch('/:id/user-id', authenticateToken, updateDoctorUserId);
router.patch('/:id/deactivate', authenticateToken, deactivateDoctor);
router.patch('/:id/activate', authenticateToken, activateDoctor);
router.put('/:id',authenticateToken, updateDoctor);
router.delete('/:id', authenticateToken,deleteDoctor);
router.get('/available',authenticateToken, getAvailableDoctors);
router.get('/available/count',authenticateToken, getAvailableDoctorsCount);
router.post('/add-extra-slots',authenticateToken, addExtraSlot);
router.get('/:id/extraslots', getExtraSlots);
router.put('/:doctorId/room', authenticateToken, updateRoomNo);


// POST /api/doctors/:doctorId/signature
router.post("/:doctorId/signature", authenticateToken, uploadDoctorSignature);





export default router;

