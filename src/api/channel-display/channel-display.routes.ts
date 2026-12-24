import { Router, Request, Response } from 'express';
import prisma from '../../service/prisma-client';
import { authenticateChannelDisplay } from '../../middleware/channel-display-auth';

/**
 * Data for the waiting-area TV (/channel/:channelId), behind a display-only
 * token. Returns exactly what the screen shows and nothing more: the TV used
 * to call the staff /appointments/by-doctor API, which sends every column of
 * every appointment (phone, PRN, …) to a browser anyone can stand in front of.
 */
const router = Router();

/** The fields the TV's queue logic reads — keep in step with tv.component. */
const QUEUE_SELECT = {
  id: true,
  patientName: true,
  date: true,
  time: true,
  status: true,
  checkedIn: true,
  // Queue order on the TV: first come, first served by check-in time.
  checkedInTime: true,
  checkedOut: true,
  endConsultation: true,
  endConsultationTime: true,
  postPond: true,
  doctor: { select: { slotDuration: true } },
} as const;

/** Today's checked-in, confirmed queue for one doctor shown on this channel. */
router.get('/:channelId/doctors/:doctorId/queue', authenticateChannelDisplay, async (req: Request, res: Response) => {
  const channel = (req as any).channelDisplay.channel as number;
  const doctorId = Number(req.params.doctorId);
  if (!Number.isInteger(doctorId) || doctorId <= 0) {
    res.status(400).json({ error: 'Invalid doctor' });
    return;
  }
  try {
    // Only doctors assigned to THIS channel — a TV can't read another room's queue.
    const assigned = await prisma.doctorAssignment.findFirst({
      where: { channelId: channel, doctorId },
      select: { id: true },
    });
    if (!assigned) {
      res.status(404).json({ error: 'Doctor is not on this channel' });
      return;
    }
    // Same day boundary as the staff endpoint the TV used before
    // (appointment.repository findAppointmentsByDoctorUserId).
    const today = new Date().toISOString().split('T')[0];
    const queue = await prisma.appointment.findMany({
      where: { doctorId, checkedIn: true, date: today, status: 'confirmed' },
      select: QUEUE_SELECT,
    });
    res.status(200).json(queue);
  } catch (error) {
    console.error('[channel-display] queue failed:', (error as Error).message);
    res.status(500).json({ error: 'Could not load the queue' });
  }
});

export default router;
