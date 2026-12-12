import { Router } from 'express';
import {
  createService,
  getServices,
  getServiceById,
  updateService,
  deleteService,
  addRepeatedDates,
  getRepeatedDatesByServiceId,
  processRepeatedAppointments,
  stopRepeat,
  getAvailableSlots,
  updateServiceStatus,
  getPackages,
  createPackage,
  updatePackage,
  lockService,
  unlockService,
  callRepeatedAppointments,
  updateServiceMessage,
  individualComplete,
  confirmedAppointments,
  cancelledAppointments,
  completedAppointments,
  PendingAppointments,
  getTodayConfirmedServices,
  getTodayMHCConfirmedServices,
  getMhcOverview,
} from './services.controller';
import {scheduleServiceCompletion} from './services.schedular';
import { authenticateToken } from './../../middleware/middleware';
import { optionalAuth } from '../../middleware/optional-auth';

const router = Router();

// Define routes for Service management

// CRUD routes
// Public: Rashtrotthana website package booking. optionalAuth lets staff keep the
// full form; anonymous callers are limited inside createService.
router.post('/', optionalAuth, createService);
router.get('/', authenticateToken, getServices);
router.get('/packages', getPackages);
router.post('/packages', authenticateToken, createPackage);
router.put('/packages/:id', authenticateToken, updatePackage);
router.get('/confirmed-appts', authenticateToken, confirmedAppointments);
router.get('/cancelled-appts', authenticateToken, cancelledAppointments);

router.get('/completed-appts', authenticateToken, completedAppointments);
router.get('/pending-appts', authenticateToken, PendingAppointments);
router.get('/today-services', authenticateToken, getTodayConfirmedServices);
router.get('/get-mhc-overview',authenticateToken ,getMhcOverview);
router.get('/today-confirmed',authenticateToken ,getTodayMHCConfirmedServices);
router.get('/available-slots', getAvailableSlots) ;
router.post('/mark-complete', authenticateToken, individualComplete);               // Fetch all services
router.get('/:id', authenticateToken, getServiceById);                 // Fetch a specific service by ID
router.put('/:id', authenticateToken, updateServiceStatus); // Update a service by ID
router.delete('/:id', authenticateToken, deleteService); // Delete a service by ID
router.post('/call-repeat', authenticateToken, callRepeatedAppointments);
// Repeated Dates Management
router.post('/:id/repeated-dates', authenticateToken, addRepeatedDates); // Add repeated dates for a service
router.get('/:id/repeated-dates', authenticateToken, getRepeatedDatesByServiceId);        // Get repeated dates for a specific service

// Example: Mark services as complete or unavailable if needed (custom actions)
router.put('/:id/update', authenticateToken, updateService);
router.put('/:id/update-message', authenticateToken, updateServiceMessage);
router.post('/process-repeated-appointments', authenticateToken, processRepeatedAppointments);
router.post('/stop-repeat', authenticateToken, stopRepeat);
router.post('/schedule-completion', authenticateToken, scheduleServiceCompletion);


router.put('/:id/lock', authenticateToken, lockService);


// Route to unlock a service
router.put('/:id/unlock', authenticateToken, unlockService);



// Additional endpoints
// router.get('/:id/details', authenticateToken, getServiceById); // Custom detailed route if needed

export default router;
