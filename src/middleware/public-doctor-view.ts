import type { Request, Response, NextFunction } from 'express';

/**
 * Public doctor endpoints (website / chatbot read them without a login).
 * For an anonymous request, the JSON is reduced before it leaves:
 *   - personal / internal fields are removed (phone, email, KMC no., sign URL,
 *     user + audit ids);
 *   - `bookedSlots` keeps only today and later, without the appointment id —
 *     the full history made GET /api/doctors ~20 MB and listed ~97k bookings.
 * Staff (valid JWT via optionalAuth, which must run first) get the full data.
 */
const HIDDEN_KEYS = new Set(['phone_number', 'phoneNumber', 'email', 'kmcNumber', 'signUrl', 'userId', 'createdBy', 'updatedBy']);

const todayIst = (): string =>
  new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);

function redact(value: unknown, today: string, depth = 0): unknown {
  if (depth > 6 || value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, today, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (HIDDEN_KEYS.has(key)) continue;
    if (key === 'bookedSlots' && Array.isArray(v)) {
      out[key] = v
        .filter((s: any) => typeof s?.date !== 'string' || s.date >= today)
        .map((s: any) => ({ id: s?.id, doctorId: s?.doctorId, date: s?.date, time: s?.time, complete: s?.complete }));
      continue;
    }
    out[key] = redact(v, today, depth + 1);
  }
  return out;
}

export const publicDoctorView = (req: Request, res: Response, next: NextFunction): void => {
  if (req.user) {
    next();
    return;
  }
  const originalJson = res.json.bind(res);
  res.json = ((body: unknown) => originalJson(redact(body, todayIst()))) as Response['json'];
  next();
};
