import type { Request, Response, NextFunction } from 'express';
import prisma from '../../service/prisma-client';

/**
 * Doctors see a patient's clinical identity (PRN, name, age, gender, blood
 * group, allergies, history) but never their contact or personal details.
 * Registration and contact work belongs to the front desk.
 *
 * The JWT carries only { id, username }, so the role is read from the DB —
 * same rule as require-role.ts.
 */

/** Keys removed (at any depth) from patient payloads sent to doctors. */
export const PATIENT_CONTACT_KEYS: ReadonlySet<string> = new Set([
  // phone numbers
  'mobileNo', 'contactNo', 'phoneNumber', 'phone', 'mobile',
  'patientPhone', 'patientPhoneNumber', 'alternatePhone', 'whatsappNumber',
  // email
  'email', 'patientEmail',
  // address
  'address', 'area', 'city', 'district', 'state', 'pin',
  // next of kin
  'nextOfKinName', 'nextOfKinRelation', 'nextOfKinPhone',
  // national health ID
  'abhaIdHash', 'abhaIdLast4',
]);

/** Deep copy of `value` with every PATIENT_CONTACT_KEYS entry removed. */
export function redactPatientContact<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => redactPatientContact(v)) as unknown as T;
  if (value === null || typeof value !== 'object' || value instanceof Date) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (PATIENT_CONTACT_KEYS.has(k)) continue;
    out[k] = redactPatientContact(v);
  }
  return out as T;
}

async function callerRole(req: Request): Promise<string | null> {
  const id = req.user?.id;
  if (typeof id !== 'number' || !Number.isFinite(id) || id <= 0) return null;
  const user = await prisma.user.findUnique({ where: { id }, select: { role: true } });
  return user?.role ?? null;
}

/**
 * Route middleware: sets res.locals.hidePatientContact for doctors. Handlers
 * pass their payload through `patientPayload(res, data)`.
 */
export const scopePatientContact = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    res.locals.hidePatientContact = (await callerRole(req)) === 'doctor';
    next();
  } catch (err) {
    next(err);
  }
};

/** Route middleware: 403 for doctors (patient registration / contact lookups). */
export const blockDoctors = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    if ((await callerRole(req)) === 'doctor') {
      res.status(403).json({ message: 'Doctors cannot access patient registration or contact details.' });
      return;
    }
    next();
  } catch (err) {
    next(err);
  }
};

/** The payload as the caller may see it (redacted for doctors). */
export function patientPayload<T>(res: Response, data: T): T {
  return res.locals?.hidePatientContact ? redactPatientContact(data) : data;
}
