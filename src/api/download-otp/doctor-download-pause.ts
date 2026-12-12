import moment from 'moment-timezone';
import prisma from '../../service/prisma-client';

/**
 * Doctors download without the email OTP or a typed reason until this date
 * (IST). From 12 Mar 2027 00:00 IST the normal gate is back automatically —
 * no deploy needed. Every download is still written to DownloadLog, with the
 * reason recorded as DOCTOR_PAUSE_REASON.
 *
 * The frontend has the same date (download-otp.service.ts) so it skips the
 * prompt; this backend check is the one that actually decides.
 */
export const DOCTOR_DOWNLOAD_PAUSE_UNTIL = '2027-03-12';
export const DOCTOR_PAUSE_REASON = 'Doctor — OTP and reason paused until 12 Mar 2027';

export function doctorPauseActive(now: Date = new Date()): boolean {
  return moment(now).tz('Asia/Kolkata').isBefore(moment.tz(DOCTOR_DOWNLOAD_PAUSE_UNTIL, 'YYYY-MM-DD', 'Asia/Kolkata'));
}

/** True when this user downloads without OTP / reason right now (doctor role, pause active). */
export async function skipsDownloadVerification(userId: number, now: Date = new Date()): Promise<boolean> {
  if (!doctorPauseActive(now)) return false;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
  return user?.role === 'doctor';
}
