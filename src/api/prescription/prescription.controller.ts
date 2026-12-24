
import { Request, Response } from 'express';
import prisma from '../../service/prisma-client';
import { syncPrescriptionToHmis } from './prescription-sync';
import { checkPaymentGate } from '../../service/payment-gate';
import { auditLog } from '../../service/app-audit';
import { normalizeDoctorName } from '../../service/doctor-name-match';
import moment from 'moment-timezone';

/** One prescribed drug row as stored on Tablet. Shared by create and edit. */
function tabletRowData(tablet: any) {
  return {
    genericName: tablet.genericName,
    brandName: tablet.brandName,
    frequency: tablet.frequency,
    duration: tablet.duration,
    instructions: tablet.instructions,
    quantity: tablet.quantity,
    // 'ml' | 'g' | 'nos' — what the quantity counts (syrup ml, tablets nos).
    quantityUnit: typeof tablet.quantityUnit === 'string' && tablet.quantityUnit.trim()
      ? tablet.quantityUnit.trim().slice(0, 10)
      : null,
  };
}

/** Prescription remarks as stored: trimmed text, or null when blank / not text. */
export function cleanRemarks(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t ? t.slice(0, 5000) : null;
}

/**
 * Is the logged-in user the doctor who wrote this prescription? Matched on the
 * stored prescriber id (web saves the Doctor id or the user id, mobile the user
 * id) or, failing that, the prescriber's name against the user's Doctor row.
 */
export async function isPrescriber(
  user: { id: number; username?: string } | undefined,
  rx: { prescribedBy: string; prescribedById: string | null },
): Promise<boolean> {
  if (!user || typeof user.id !== 'number') return false;
  const doctor = await prisma.doctor.findFirst({ where: { userId: user.id }, select: { id: true, name: true } });
  const ids = new Set([String(user.id), ...(user.username ? [user.username] : []), ...(doctor ? [String(doctor.id)] : [])]);
  if (rx.prescribedById && ids.has(String(rx.prescribedById).trim())) return true;
  return !!doctor && !!normalizeDoctorName(rx.prescribedBy) && normalizeDoctorName(rx.prescribedBy) === normalizeDoctorName(doctor.name);
}

/**
 * PUT /api/prescription/:prescriptionId — the prescribing doctor corrects their
 * own prescription on the day it was written. Replaces the drug rows, logs the
 * before/after, and re-sends it through the HMIS step (which follows the HMIS
 * on/off switch). No WhatsApp is sent.
 */
export const updatePrescription = async (req: Request, res: Response) => {
  try {
    const { prescriptionId } = req.params;
    const tablets = Array.isArray(req.body?.tablets)
      ? req.body.tablets.filter((t: any) => t && (String(t.genericName ?? '').trim() || String(t.brandName ?? '').trim()))
      : [];
    if (!tablets.length) {
      res.status(400).json({ message: 'Add at least one medicine.' });
      return;
    }

    const existing = await prisma.prescription.findUnique({
      where: { prescriptionId },
      include: { tablets: { orderBy: { id: 'asc' } } },
    });
    if (!existing) {
      res.status(404).json({ message: 'Prescription not found' });
      return;
    }
    if (!(await isPrescriber(req.user as any, existing))) {
      res.status(403).json({ message: 'Only the doctor who wrote this prescription can edit it.' });
      return;
    }
    const today = moment().tz('Asia/Kolkata').format('YYYY-MM-DD');
    if (existing.prescribedDate !== today) {
      res.status(403).json({ message: 'Only today\'s prescriptions can be edited.' });
      return;
    }

    // Only touch remarks when the caller sends the field (older clients don't).
    const remarksSent = req.body && Object.prototype.hasOwnProperty.call(req.body, 'remarks');
    const remarks = remarksSent ? cleanRemarks(req.body.remarks) : existing.remarks;

    const updated = await prisma.$transaction(async (tx) => {
      await tx.tablet.deleteMany({ where: { prescriptionId } });
      return tx.prescription.update({
        where: { prescriptionId },
        data: { remarks, tablets: { create: tablets.map(tabletRowData) } },
        include: { tablets: { orderBy: { id: 'asc' } } },
      });
    });

    const brief = (rows: any[]) => rows.map((t) => ({
      genericName: t.genericName, brandName: t.brandName, frequency: t.frequency, duration: t.duration,
      instructions: t.instructions, quantity: t.quantity, quantityUnit: t.quantityUnit,
    }));
    await auditLog(req, {
      module: 'prescription',
      action: 'UPDATE',
      entityType: 'Prescription',
      entityId: existing.id,
      payload: {
        prescriptionId, prn: existing.prn,
        before: brief(existing.tablets), after: brief(updated.tablets),
        ...(existing.remarks !== updated.remarks && { remarksBefore: existing.remarks, remarksAfter: updated.remarks }),
      },
    });

    res.status(200).json({ message: 'Prescription updated', data: updated });

    // Same HMIS step as a new prescription (off while HMIS push is switched off).
    syncPrescriptionToHmis(updated, 'prescription_updated').catch((err) =>
      console.error('HMIS prescription sync (update) failed:', err)
    );
  } catch (error) {
    console.error('Error updating prescription:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const generatePrescriptionId = async (): Promise<string> => {
  const latest = await prisma.prescription.findFirst({
    orderBy: { id: 'desc' },
    select: { id: true },
  });

  const nextNumber = latest ? latest.id + 1 : 1;
  const formattedNumber = String(nextNumber).padStart(3, '0');
  return `JMRH-RX-${formattedNumber}`;
};

export const createPrescription = async (req: Request, res: Response) => {
  try {
    const { prescribedBy, prn, patientName, tablets, prescribedDate, prescribedById, prescribedByKMC, appointmentId, remarks } = req.body;

    // Phase 2.5 / WF-1 — block prescription save until the OPD fee is paid.
    // Gate is a no-op if appointmentId isn't on the body (soft rollout); the
    // miss is audited so we can find legacy callers.
    const gate = await checkPaymentGate(req, { appointmentId, action: 'prescription' });
    if (!gate.ok) {
      res.status(402).json({ error: gate.reason, paymentStatus: gate.paymentStatus });
      return;
    }

    const prescriptionId = await generatePrescriptionId();

    const newPrescription = await prisma.prescription.create({
      data: {
        prescriptionId,
        prescribedBy,
        prn,
        patientName,
        prescribedDate,
        prescribedById,
        prescribedByKMC,
        remarks: cleanRemarks(remarks),
        tablets: {
          create: tablets.map(tabletRowData),
        },
      },
      include: {
        tablets: true,
      },
    });

    await auditLog(req, {
      module: 'prescription',
      action: 'CREATE',
      entityType: 'Prescription',
      entityId: newPrescription.id,
      payload: { prescriptionId, prn, tabletCount: tablets?.length ?? 0, appointmentId },
    });

    // No automatic WhatsApp here: the patient gets the medicines inside the visit
    // summary, sent only when the doctor presses WhatsApp on the OPD note.
    // (pushPrescriptionReady in record-push.service is kept for later use.)

    res.status(201).json({ message: 'Prescription created', data: newPrescription });

    // Async HMIS sync (fire-and-forget, doesn't block response)
    syncPrescriptionToHmis(newPrescription).catch((err) =>
      console.error('HMIS prescription sync failed:', err)
    );
  } catch (error) {
    console.error('Error creating prescription:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};
export const getPrescriptionByPrn = async (req: Request, res: Response) => {
  try {
    const { prn } = req.params;

    if (!prn) {
       res.status(400).json({ message: 'PRN is required' });
       return
    }

    const prescriptions = await prisma.prescription.findMany({
      where: { prn },
      include: {
        // Insertion order is the clinical order — a tapering regimen's stages
        // ("Days 1–7", "then Days 8–14") must print in the sequence they were
        // entered, so make that explicit rather than relying on the default.
        tablets: { orderBy: { id: 'asc' } },
      },
      orderBy: {
        prescribedDate: 'desc',
      },
    });

    if (!prescriptions.length) {
       res.status(404).json({ message: 'No prescriptions found for this PRN' });
       return
    }

    res.status(200).json(prescriptions);
  } catch (error) {
    console.error('Error fetching prescriptions by PRN:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const createTablet = async (req: Request, res: Response) => {
  try {
    // Sprint 4b.2 — createdBy is now server-derived (was: req.body.doctorId).
    // authenticateToken middleware guarantees req.user at this point.
    if (!req.user?.username) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const { genericName, brandName, type, description } = req.body;
    const existing = await prisma.tabletMaster.findFirst({
      where: { brandName },
    });

    if (existing) {
       res.status(200).json(existing);
       return
    }

    const newTablet = await prisma.tabletMaster.create({
      data: {
        genericName,
        brandName,
        type,
        description,
        createdBy: req.user.username,
      },
    });

    res.status(201).json(newTablet);
  } catch (error) {
    console.error('Error creating tablet:', error);
    res.status(500).json({ message: 'Failed to create tablet' });
  }
};

// Get all tablets
export const getAllTablets = async (_req: Request, res: Response) => {
  try {
    const tablets = await prisma.tabletMaster.findMany();
    res.status(200).json(tablets);
  } catch (error) {
    console.error('Error fetching tablets:', error);
    res.status(500).json({ message: 'Failed to fetch tablets' });
  }
};

// Update a tablet — used by the unified Masters admin page. Re-checks brand
// uniqueness against OTHER rows so a rename doesn't collide.
export const updateTablet = async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (Number.isNaN(id)) {
      res.status(400).json({ error: 'id must be a number' });
      return;
    }
    const { genericName, brandName, type, description } = req.body;
    if (!genericName?.trim() || !brandName?.trim() || !type?.trim()) {
      res.status(400).json({ error: 'genericName, brandName and type are required' });
      return;
    }
    const clash = await prisma.tabletMaster.findFirst({
      where: { brandName: brandName.trim(), NOT: { id } },
    });
    if (clash) {
      res.status(409).json({ error: `Another tablet already uses brand name "${brandName}"` });
      return;
    }
    const updated = await prisma.tabletMaster.update({
      where: { id },
      data: {
        genericName: genericName.trim(),
        brandName: brandName.trim(),
        type: type.trim(),
        description: description ?? null,
      },
    });
    res.status(200).json(updated);
  } catch (error) {
    console.error('Error updating tablet:', error);
    res.status(500).json({ message: 'Failed to update tablet' });
  }
};

// Get by ID
export const getTabletById = async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    const tablet = await prisma.tabletMaster.findUnique({ where: { id } });

    if (!tablet) {
      res.status(404).json({ message: 'Tablet not found' });
      return
    }

    res.status(200).json(tablet);
  } catch (error) {
    res.status(500).json({ message: 'Error fetching tablet' });
  }
};
// Save favorite tablet
export const saveFavoriteTablet = async (req: Request, res: Response) => {
  try {
    const {favorites} = req.body; // Expecting an array

    if (!Array.isArray(favorites) || favorites.length === 0) {
       res.status(400).json({ message: 'Invalid or empty favorites list' });
       return
    }

    console.log('Received favorites:', favorites);
    
    // Upsert, not createMany+skipDuplicates: re-starring a medicine (or
    // editing it in the Favorites popup) must refresh its saved
    // frequency / duration / instructions instead of silently keeping the old ones.
    await prisma.$transaction(
      favorites.map((fav: any) => {
        const dosing = {
          frequency: fav.frequency ?? null,
          duration: fav.duration ?? null,
          instructions: fav.instructions ?? null,
        };
        return prisma.favoriteTablet.upsert({
          where: { userId_tabletId: { userId: String(fav.userId), tabletId: Number(fav.tabletId) } },
          create: { userId: String(fav.userId), tabletId: Number(fav.tabletId), ...dosing },
          update: dosing,
        });
      }),
    );


    res.status(200).json({ message: 'Favorites saved successfully' });

  } catch (error) {
    console.error('Error saving favorite:', error);
    res.status(500).json({ message: 'Failed to save favorite' });
  }
};

// Get all favorites for a user
export const getFavoritesByUser = async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;

    const favorites = await prisma.favoriteTablet.findMany({
      where: { userId },
      include: { tablet: true }
    });

    res.status(200).json(favorites);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch favorites' });
  }
};

// Remove favorite
export const removeFavoriteTablet = async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    await prisma.favoriteTablet.delete({ where: { id } });

    res.status(200).json({ message: 'Favorite removed' });
  } catch (error) {
    res.status(500).json({ message: 'Error deleting favorite' });
  }
};
// favorite.controller.ts
export const getAllFavorites = async (_req: Request, res: Response) => {
  try {
    const favorites = await prisma.favoriteTablet.findMany({
      include: {
        tablet: true // includes genericName, brandName, type
      }
    });

    res.status(200).json(favorites);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch favorites' });
  }
};

export const addAllergies = async (req: Request, res: Response) => {
  const allergies = req.body.allergies; // [{ prn, genericName }]
  if (!Array.isArray(allergies) || allergies.length === 0) {
     res.status(400).json({ message: 'Invalid or empty allergies' });
     return
  }

  try {
    const created = await prisma.allergy.createMany({
      data: allergies,
      skipDuplicates: true,
    });
    res.status(201).json(created);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error saving allergies' });
  }
};

export const getAllergiesByPrn = async (req: Request, res: Response) => {
  const { prn } = req.params;
  try {
    const list = await prisma.allergy.findMany({ where: { prn } });
    res.json(list);
  } catch (err) {
    res.status(500).json({ message: 'Error fetching allergies' });
  }
};

export const deleteAllergy = async (req: Request, res: Response) => {
  const id = parseInt(req.params.id);
  try {
    await prisma.allergy.delete({ where: { id } });
    res.status(204).end();
  } catch (err) {
    res.status(500).json({ message: 'Error deleting allergy' });
  }
};
