import { Request, Response } from 'express';
import prisma from '../../service/prisma-client';
import { getClinicalActor, stripAuditFields } from '../../middleware/audit-guard';
import { pickUpdatable } from '../../service/safe-update';


// Create history note
export const createDoctorNote = async (req: Request, res: Response) => {
  try {
    const actorId = getClinicalActor(req, res);
    if (actorId === null) return;

    const note = await prisma.historyNotes.create({
      data: {
        ...pickUpdatable<{ prn: number; date: string }>('HistoryNotes', req.body),
        createdBy: req.user!.username,
        updatedBy: req.user!.username,
      },
    });

    res.status(201).json({ message: 'History note created successfully', data: note });
  } catch (error) {
    console.error('Error creating note:', error);
    res.status(500).json({ message: 'Failed to create history note', error });
  }
};

// Get all notes
export const getAllDoctorNotes = async (_req: Request, res: Response) => {
  try {
    const notes = await prisma.historyNotes.findMany({
      orderBy: { createdAt: 'desc' },
    });

    res.json(notes);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch history notes', error });
  }
};

// Get notes by PRN and optional date
export const getDoctorNotesByPRN = async (req: Request, res: Response) => {
  const { prn } = req.params;
  const date = req.query.date as string; // optional

  try {

    if (!date) {
      res.status(400).json({ message: 'Date is required' });
      return
   }

   const existing = await prisma.historyNotes.findFirst({
     where: {
       prn: Number(prn),
       date: date,
     }
   });

    res.json(existing);
  } catch (error) {
    console.error('Error fetching history notes:', error);
    res.status(500).json({ message: 'Failed to fetch history notes', error });
  }
};
export const updateDoctorNoteByPRNAndDate = async (req: Request, res: Response) => {
  try {
    const actorId = getClinicalActor(req, res);
    if (actorId === null) return;

    const { prn } = req.params;
    const date = req.query.date as string;
    const payload = stripAuditFields({ ...req.body });

    if (!date) {
       res.status(400).json({ message: 'Date is required' });
       return
    }

    const existing = await prisma.historyNotes.findFirst({
      where: {
        prn: Number(prn),
        date: date,
      }
    });

    let result;

    if (existing) {
      // Update existing note
      result = await prisma.historyNotes.update({
        where: { id: existing.id },
        data: {
          ...pickUpdatable('HistoryNotes', payload),
          prn: Number(prn), // Ensure PRN is stored as a number
          date, // Ensure date is stored correctly
          updatedBy: req.user!.username,
        },
      });
    } else {
      // Create new note
      result = await prisma.historyNotes.create({
        data: {
          prn: Number(prn),
          date,
          ...pickUpdatable('HistoryNotes', payload),
          createdBy: req.user!.username,
          updatedBy: req.user!.username,
        }
      });
    }

    res.status(200).json({ message: 'History note saved successfully', data: result });

  } catch (error) {
    console.error('Error saving history note:', error);
    res.status(500).json({ message: 'Failed to save history note', error });
  }
};

