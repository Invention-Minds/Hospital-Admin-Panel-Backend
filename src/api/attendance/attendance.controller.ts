import { Request, Response } from 'express';
import moment from 'moment-timezone';
import prisma from '../../service/prisma-client';
import {
  getArrival, getArrivals, markArrived, unmarkArrived, todayKey, endConsultationDay, sameRoom,
} from './attendance.store';
import { notifyDoctorAttendance } from '../appointments/appointment.controller';
import { updateDoctorAssignments } from '../whatsapp/whatsapp.controller';
import { recordDoctorChange, doctorName, labelsForUsernames } from '../doctor/doctor-change-log';

const istTime = (d: Date) => moment(d).tz('Asia/Kolkata').format('h:mm A');

// GET /api/attendance/today?date=YYYY-MM-DD -> doctors marked "came" that day.
// `doctorIds` is kept for the existing callers; `arrivals` carries the times
// and who marked each one (markedByLabel = "Name (Job title)").
export const getTodayAttendance = async (req: Request, res: Response): Promise<void> => {
  const date = (req.query?.date as string) || todayKey();
  const arrivals = await getArrivals(date);
  const labels = await labelsForUsernames(arrivals.map((a) => a.markedBy));
  res.status(200).json({
    date,
    doctorIds: arrivals.map((a) => a.doctorId),
    arrivals: arrivals.map((a) => ({
      ...a,
      markedByLabel: a.markedBy ? labels.get(a.markedBy) ?? a.markedBy : null,
    })),
  });
};

/** Today's appointments still waiting on this doctor (checked in, not finished). */
const pendingPatients = (doctorId: number): Promise<number> =>
  prisma.appointment.count({
    where: {
      doctorId,
      date: todayKey(),
      status: 'confirmed',
      checkedIn: true,
      NOT: { endConsultation: true },
    },
  });

/** Ends one doctor's day and logs it. Shared by End consultation and the room hand-over. */
const endDoctorDay = async (req: Request, doctorId: number, endedBy: string | undefined, note?: string): Promise<boolean> => {
  const ended = await endConsultationDay(doctorId, endedBy);
  if (ended) {
    await recordDoctorChange(req, {
      action: 'CONSULTATION_ENDED',
      doctorId,
      doctorName: await doctorName(doctorId),
      summary: `Consultation ended ${istTime(new Date())}${note ? ` (${note})` : ''}`,
      details: { date: todayKey() },
      alert: false,
    });
  }
  return ended;
};

// POST /api/attendance/mark
//   { doctorId, roomNo?, roomScope?: 'today' | 'permanent', endDoctorId? }
// Refuses with 409 ROOM_OCCUPIED when another doctor is still in the room
// (arrived and not ended). The desk then either gives a different room
// (roomNo + roomScope) or ends the other doctor's day (endDoctorId).
export const markDoctorArrived = async (req: Request, res: Response): Promise<void> => {
  const doctorId = Number(req.body?.doctorId);
  if (!doctorId || Number.isNaN(doctorId)) {
    res.status(400).json({ error: 'doctorId is required' });
    return;
  }

  const markedBy = (req as any)?.user?.username ?? (req.body?.markedBy as string) ?? undefined;
  const newRoom = typeof req.body?.roomNo === 'string' ? req.body.roomNo.trim() : '';
  const roomScope: 'today' | 'permanent' = req.body?.roomScope === 'permanent' ? 'permanent' : 'today';
  const endDoctorId = Number(req.body?.endDoctorId) || null;

  const doctor = await prisma.doctor.findUnique({ where: { id: doctorId }, select: { id: true, name: true, roomNo: true } });
  if (!doctor) {
    res.status(404).json({ error: 'Doctor not found' });
    return;
  }
  const alreadyArrived = await getArrival(doctorId);

  // The room this doctor will sit in once marked.
  const room = newRoom || alreadyArrived?.roomNo || doctor.roomNo || null;

  if (room) {
    const others = await prisma.doctorAttendance.findMany({
      where: { date: todayKey(), endedAt: null, doctorId: { not: doctorId } },
      select: { doctorId: true, roomNo: true, doctor: { select: { name: true, roomNo: true } } },
    });
    const clashes = others.filter((o) => sameRoom(room, o.roomNo ?? o.doctor.roomNo));
    const blocking = clashes.find((c) => c.doctorId !== endDoctorId);
    if (blocking) {
      res.status(409).json({
        code: 'ROOM_OCCUPIED',
        room,
        occupiedBy: { doctorId: blocking.doctorId, name: blocking.doctor.name },
        error: `${blocking.doctor.name} is still in Room ${room} and has not ended consultation.`,
      });
      return;
    }
    for (const c of clashes) {
      await endDoctorDay(req, c.doctorId, markedBy, `room ${room} handed to ${doctor.name}`);
    }
  }

  // Room change: permanent updates the doctor; today-only sits on the arrival row.
  let todayRoom: string | null | undefined;
  if (newRoom && roomScope === 'permanent') {
    todayRoom = null;
    if ((doctor.roomNo ?? '') !== newRoom) {
      await prisma.doctor.update({ where: { id: doctorId }, data: { roomNo: newRoom } });
      await recordDoctorChange(req, {
        action: 'ROOM_CHANGE',
        doctorId,
        doctorName: doctor.name,
        summary: `Room changed to ${newRoom}`,
        changes: [{ field: 'Room', from: doctor.roomNo ?? null, to: newRoom }],
      });
    }
  } else if (newRoom) {
    todayRoom = sameRoom(newRoom, doctor.roomNo) ? null : newRoom;
    if (todayRoom) {
      await recordDoctorChange(req, {
        action: 'ROOM_CHANGE',
        doctorId,
        doctorName: doctor.name,
        summary: `Room ${newRoom} for today only`,
        changes: [{ field: 'Room (today)', from: alreadyArrived?.roomNo ?? doctor.roomNo ?? null, to: newRoom }],
        alert: false,
      });
    }
  }

  const doctorIds = await markArrived(doctorId, markedBy, todayRoom);

  // Respond immediately — the arrival is already saved. Rebuild the channel
  // assignments and nudge the TVs in the background so the admin UI isn't
  // blocked on that (potentially multi-second) work.
  res.status(200).json({ date: todayKey(), doctorIds });

  updateDoctorAssignments()
    .then(() => notifyDoctorAttendance({ doctorId, present: true, date: todayKey() }))
    .catch((error) => console.error('Error rebuilding assignments after mark:', error));

  // Doctor Updates log (no bell alert). Re-marking an existing arrival keeps
  // the original row, so only a new arrival is logged.
  if (!alreadyArrived) {
    const arrival = await getArrival(doctorId);
    if (arrival) {
      await recordDoctorChange(req, {
        action: 'ARRIVED',
        doctorId,
        doctorName: await doctorName(doctorId),
        summary: `Arrived ${istTime(arrival.arrivedAt)}`,
        details: { date: todayKey(), arrivedAt: arrival.arrivedAt },
        alert: false,
      });
    }
  }
};

// POST /api/attendance/end { doctorId, force? }
// Doctor done for the day: leaves the TV and frees the room. Refuses with 409
// PATIENTS_WAITING while checked-in patients are unfinished, unless force.
export const endDoctorConsultation = async (req: Request, res: Response): Promise<void> => {
  const doctorId = Number(req.body?.doctorId);
  if (!doctorId || Number.isNaN(doctorId)) {
    res.status(400).json({ error: 'doctorId is required' });
    return;
  }
  const arrival = await getArrival(doctorId);
  if (!arrival) {
    res.status(404).json({ code: 'NOT_ARRIVED', error: 'Doctor is not marked arrived today.' });
    return;
  }
  if (arrival.endedAt) {
    res.status(200).json({ date: todayKey(), endedAt: arrival.endedAt, alreadyEnded: true });
    return;
  }
  if (req.body?.force !== true) {
    const waiting = await pendingPatients(doctorId);
    if (waiting > 0) {
      res.status(409).json({
        code: 'PATIENTS_WAITING',
        waiting,
        error: `${waiting} checked-in patient${waiting === 1 ? ' is' : 's are'} not finished yet.`,
      });
      return;
    }
  }

  const endedBy = (req as any)?.user?.username ?? undefined;
  await endDoctorDay(req, doctorId, endedBy);
  res.status(200).json({ date: todayKey(), endedAt: new Date() });

  updateDoctorAssignments()
    .then(() => notifyDoctorAttendance({ doctorId, present: false, date: todayKey() }))
    .catch((error) => console.error('Error rebuilding assignments after end:', error));
};

// POST /api/attendance/unmark { doctorId }
export const unmarkDoctorArrived = async (req: Request, res: Response): Promise<void> => {
  const doctorId = Number(req.body?.doctorId);
  if (!doctorId || Number.isNaN(doctorId)) {
    res.status(400).json({ error: 'doctorId is required' });
    return;
  }

  // Read before deleting — unmarking removes the row, so this is the only
  // place left to record what was undone and who had marked it.
  const before = await getArrival(doctorId);
  const doctorIds = await unmarkArrived(doctorId);

  // Respond immediately; rebuild assignments + notify TVs in the background.
  res.status(200).json({ date: todayKey(), doctorIds });

  updateDoctorAssignments()
    .then(() => notifyDoctorAttendance({ doctorId, present: false, date: todayKey() }))
    .catch((error) => console.error('Error rebuilding assignments after unmark:', error));

  if (before) {
    const markedByLabel = before.markedBy
      ? (await labelsForUsernames([before.markedBy])).get(before.markedBy) ?? before.markedBy
      : null;
    await recordDoctorChange(req, {
      action: 'ARRIVAL_UNDONE',
      doctorId,
      doctorName: await doctorName(doctorId),
      summary: `Arrival undone (was marked ${istTime(before.arrivedAt)}${markedByLabel ? ` by ${markedByLabel}` : ''})`,
      details: { date: todayKey(), arrivedAt: before.arrivedAt, markedBy: markedByLabel },
      alert: false,
    });
  }
};
