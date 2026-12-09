// src/routes/prescriptionRoutes.ts
import express from 'express';
import { createPrescription, saveFavoriteTablet, getFavoritesByUser, removeFavoriteTablet, getTabletById, getAllTablets, createTablet, updateTablet, getAllFavorites, addAllergies, getAllergiesByPrn, deleteAllergy, getPrescriptionByPrn, updatePrescription } from './prescription.controller';
import { authenticateToken } from '../../middleware/middleware';

const router = express.Router();

router.post('/',authenticateToken, createPrescription);
router.post('/favorites',authenticateToken, saveFavoriteTablet);
router.get('/favorites', authenticateToken,getAllFavorites);
router.get('/favorites/:userId',authenticateToken, getFavoritesByUser);
router.delete('/favorites/:id',authenticateToken, removeFavoriteTablet);
router.get('/tablets/:id',authenticateToken, getTabletById);
router.post('/tablets', authenticateToken, createTablet); // Sprint 4b.2 — TabletMaster.createdBy now server-derived
router.put('/tablets/:id', authenticateToken, updateTablet);
router.get('/tablets',authenticateToken, getAllTablets);
router.post('/allergies',authenticateToken, addAllergies);
router.get('/allergies/:prn',authenticateToken, getAllergiesByPrn);
router.delete('/allergies/:id',authenticateToken, deleteAllergy);
router.get('/:prn', authenticateToken, getPrescriptionByPrn);
// Prescriber corrects their own prescription, same day only (checked in the controller).
router.put('/:prescriptionId', authenticateToken, updatePrescription);



export default router;
