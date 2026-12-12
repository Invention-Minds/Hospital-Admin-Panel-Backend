import { Router } from 'express';
import {
  createService,
  getServices,
  getServiceById,
  updateService,
  deleteService,
  updateServiceStatus,
  getPackages,
  lockService,
  unlockService,

  updateServiceMessage,
  getAvailableSlots,
  createNewService,
  getAppointmentByServiceId,
  getDetailsByPRN,
  getTodayConfirmedServices,
} from './service-radiology.controller';
// import {scheduleServiceCompletion} from './services.schedular';
import { authenticateToken } from './../../middleware/middleware';

const router = Router();

// Define routes for Service management

// CRUD routes
router.post('/', authenticateToken, createService); // Create a new service — staff only (admin panel; no website caller)
router.get('/', authenticateToken, getServices);
router.get('/packages', getPackages)
router.get('/available-slots', getAvailableSlots);
router.post('/new', authenticateToken, createNewService);
router.get('/today-services', authenticateToken, getTodayConfirmedServices)
router.get('/appts-by-serviceId', authenticateToken, getAppointmentByServiceId);// Fetch all services
router.post('/get-details-by-prn', authenticateToken, getDetailsByPRN)
router.get('/:id', authenticateToken, getServiceById);                 // Fetch a specific service by ID
router.put('/:id', authenticateToken, updateServiceStatus); // Update a service by ID
router.delete('/:id', authenticateToken, deleteService); // Delete a service by ID
router.put('/:id/update', authenticateToken, updateService);
router.put('/:id/update-message', authenticateToken, updateServiceMessage);
router.put('/:id/lock', authenticateToken, lockService);
router.put('/:id/unlock', authenticateToken, unlockService);

export default router;
