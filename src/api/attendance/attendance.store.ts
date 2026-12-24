import moment from 'moment-timezone';
import prisma from '../../service/prisma-client';

// Daily doctor-arrival state, held in DoctorAttendance (one row per doctor per
// day). This used to be a JSON file beside the process, which recorded only a
// list of ids for the current day and pruned every other day on each write —
// no arrival time, and no history. The consultation analytics need both.

type AttendanceEntry = {
  doctorId: number;
  arrivedAt: Date;
  markedBy: string | null;
  /** Today-only room; null = the doctor's usual room. */
  roomNo: string | null;
  /** Set once the doctor pressed "End consultation" for the day. */
  endedAt: Date | null;
  endedBy: string | null;
};

const ENTRY_SELECT = {
  doctorId: true,
  arrivedAt: true,
  markedBy: true,
  roomNo: true,
  endedAt: true,
  endedBy: true,
} as const;

/** Room numbers are typed by hand ("12", " 12 ", "R12"), so compare loosely. */
export const sameRoom = (a?: string | null, b?: string | null): boolean =>
  !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();

// Date key in Asia/Kolkata so it matches updateDoctorAssignments' todayDate.
export const todayKey = (): string => moment().tz('Asia/Kolkata').format('YYYY-MM-DD');

/** Ids of the doctors marked arrived on a day. Defaults to today. */
export const getArrivedIds = async (date: string = todayKey()): Promise<number[]> => {
  try {
    const rows = await prisma.doctorAttendance.findMany({
      where: { date },
      select: { doctorId: true },
    });
    return rows.map((r) => r.doctorId);
  } catch (error) {
    // Attendance only gates the TV display; a read failure must not take the
    // OPD down with it.
    console.error('Error reading doctor attendance:', error);
    return [];
  }
};

/** Back-compat alias — the TV assignment job still asks for "today". */
export const getTodayIds = (): Promise<number[]> => getArrivedIds();

/**
 * Doctors on duty right now: arrived today and not yet ended. Value is the
 * today-only room (null = use Doctor.roomNo). The TV shows exactly these.
 */
export const getActiveToday = async (): Promise<Map<number, string | null>> => {
  const map = new Map<number, string | null>();
  try {
    const rows = await prisma.doctorAttendance.findMany({
      where: { date: todayKey(), endedAt: null },
      select: { doctorId: true, roomNo: true },
    });
    for (const r of rows) map.set(r.doctorId, r.roomNo);
  } catch (error) {
    console.error('Error reading active doctors:', error);
  }
  return map;
};

/** Arrival times for a day, for callers that need when and not just who. */
export const getArrivals = async (date: string = todayKey()): Promise<AttendanceEntry[]> => {
  try {
    const rows = await prisma.doctorAttendance.findMany({
      where: { date },
      select: ENTRY_SELECT,
    });
    return rows;
  } catch (error) {
    console.error('Error reading doctor attendance:', error);
    return [];
  }
};

/** One doctor's arrival row for a day, or null. Defaults to today. */
export const getArrival = async (doctorId: number, date: string = todayKey()): Promise<AttendanceEntry | null> => {
  try {
    return await prisma.doctorAttendance.findUnique({
      where: { doctorId_date: { doctorId, date } },
      select: ENTRY_SELECT,
    });
  } catch (error) {
    console.error('Error reading doctor arrival:', error);
    return null;
  }
};

/**
 * Arrival times for a date range, keyed "doctorId|date". Used by the
 * consultation summary, which reports across a range and would otherwise need
 * one query per day.
 */
export const getArrivalsInRange = async (
  from: string,
  to: string,
): Promise<Map<string, Date>> => {
  const map = new Map<string, Date>();
  try {
    const rows = await prisma.doctorAttendance.findMany({
      where: { date: { gte: from, lte: to } },
      select: { doctorId: true, date: true, arrivedAt: true },
    });
    for (const r of rows) map.set(`${r.doctorId}|${r.date}`, r.arrivedAt);
  } catch (error) {
    console.error('Error reading doctor attendance range:', error);
  }
  return map;
};

export const isArrivedToday = async (doctorId: number): Promise<boolean> =>
  (await getArrivedIds()).includes(doctorId);

/**
 * Mark a doctor arrived today. Idempotent: re-marking keeps the original
 * arrival time rather than pushing it later, because the first mark is the one
 * that reflects when they actually turned up.
 */
export const markArrived = async (
  doctorId: number,
  markedBy?: string,
  /** undefined = leave the room as it is; null = back to the usual room. */
  todayRoom?: string | null,
): Promise<number[]> => {
  const date = todayKey();
  const room = todayRoom === undefined ? {} : { roomNo: todayRoom };
  try {
    await prisma.doctorAttendance.upsert({
      where: { doctorId_date: { doctorId, date } },
      create: { doctorId, date, arrivedAt: new Date(), markedBy: markedBy ?? null, ...room },
      // Already arrived — keep arrivedAt. Re-marking after "End consultation"
      // (e.g. an evening session) reopens the day.
      update: { endedAt: null, endedBy: null, ...room },
    });
  } catch (error) {
    console.error('Error marking doctor arrived:', error);
  }
  return getArrivedIds(date);
};

/** Doctor finished for the day. Returns false if they were not marked arrived. */
export const endConsultationDay = async (doctorId: number, endedBy?: string): Promise<boolean> => {
  const { count } = await prisma.doctorAttendance.updateMany({
    where: { doctorId, date: todayKey(), endedAt: null },
    data: { endedAt: new Date(), endedBy: endedBy ?? null },
  });
  return count > 0;
};

/** Undo a mark made in error. Deletes the row, so no arrival time survives. */
export const unmarkArrived = async (doctorId: number): Promise<number[]> => {
  const date = todayKey();
  try {
    await prisma.doctorAttendance.deleteMany({ where: { doctorId, date } });
  } catch (error) {
    console.error('Error unmarking doctor arrived:', error);
  }
  return getArrivedIds(date);
};
