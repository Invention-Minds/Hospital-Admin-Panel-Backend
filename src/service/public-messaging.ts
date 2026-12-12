/**
 * Guards for the endpoints the public Rashtrotthana website calls without a login
 * (booking, chatbot, contact forms).
 *
 * The website cannot keep a secret — anything in its JS is readable — so an
 * anonymous caller is never allowed to choose who gets a message or what it says:
 *   - patient WhatsApp/SMS acknowledgements are sent by the server when the
 *     booking / request is saved, to the number on that record, with fixed
 *     templates (see sendPublicBookingAck / sendPublicDoorstepAck);
 *   - website emails only reach the hospital's own inboxes (allowlist);
 *   - free text that ends up in a patient message is reduced to a plain name
 *     (letters only — no links, no numbers);
 *   - per-IP and per-phone limits stop flooding.
 * Staff requests (valid JWT → req.user) keep their existing behaviour.
 */
import type { Request } from 'express';
import axios from 'axios';
import { clientIp } from '../middleware/rate-limit';
import { sendGoBuzzMessage, formatGoBuzzNumber } from '../api/whatsapp/whatsapp.controller';

export const isStaffRequest = (req: Request): boolean => !!req.user;

/** Letters (any script), spaces, apostrophes and hyphens only — no URLs, digits or symbols. */
export function cleanPersonName(value: unknown, max = 60): string {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[^\p{L}\p{M}' -]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
}

/** Short label (package / service name): letters, digits, spaces and & ( ) + - only — no dots or slashes, so no links. */
export function cleanLabel(value: unknown, max = 80): string {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[^\p{L}\p{M}\p{N} &()+-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
}

const PREFIXES =['Mr.', 'Mrs.', 'Ms.', 'Miss', 'Master', 'Baby', 'Dr.'];
export function cleanPrefix(value: unknown): string {
  const v = String(value ?? '').trim().toLowerCase();
  return PREFIXES.find((p) => p.toLowerCase() === v || p.toLowerCase().replace('.', '') === v) ?? '';
}

/** Indian mobile → "91XXXXXXXXXX", or null when it isn't one. */
export function cleanIndianMobile(value: unknown): string | null {
  let d = String(value ?? '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? `91${d}` : null;
}

export const isOtpCode = (value: unknown): boolean => /^\d{4,6}$/.test(String(value ?? ''));

// ---- in-memory sliding-window counters (per process, like rate-limit.ts) ----
const hits = new Map<string, number[]>();
const sweep = setInterval(() => {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const [k, arr] of hits) {
    const kept = arr.filter((t) => t > cutoff);
    if (kept.length) hits.set(k, kept);
    else hits.delete(k);
  }
}, 10 * 60 * 1000);
if (typeof sweep.unref === 'function') sweep.unref();

/** Records a hit and returns false when `key` already had `max` hits within `windowMs`. */
export function allowPublicHit(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => t > now - windowMs);
  if (recent.length >= max) {
    hits.set(key, recent);
    return false;
  }
  recent.push(now);
  hits.set(key, recent);
  return true;
}

const HOUR = 60 * 60 * 1000;

/** Per-IP cap for anonymous website calls of one kind (booking, email, otp …). */
export const allowPublicIp = (req: Request, kind: string, max: number, windowMs = HOUR): boolean =>
  allowPublicHit(`${kind}:ip:${clientIp(req)}`, max, windowMs);

// ---- recipients the website may reach ----
const DEFAULT_WEBSITE_EMAILS =
  'patientservices@rashtrotthanahospital.com,frontoffice@rashtrotthanahospital.com';

const listEnv = (raw: string | undefined): string[] =>
  String(raw ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

const asList = (value: unknown): string[] =>
  (Array.isArray(value) ? value : String(value ?? '').split(','))
    .map((s) => String(s).trim().toLowerCase())
    .filter(Boolean);

/**
 * Hospital inboxes an anonymous website email may go to (WEBSITE_ALLOWED_EMAILS,
 * comma-separated). Addresses not on the list are dropped; if none are left the
 * mail goes to the first allowed inbox, so a lead is never lost.
 */
export function websiteEmailRecipients(requested: unknown): string[] {
  const allowed = listEnv(process.env.WEBSITE_ALLOWED_EMAILS || DEFAULT_WEBSITE_EMAILS);
  const picked = asList(requested).filter((a) => allowed.includes(a));
  return picked.length ? picked : allowed.slice(0, 1);
}

/**
 * Staff WhatsApp numbers that may receive website-lead alerts
 * (WEBSITE_LEAD_WHATSAPP_NUMBERS, comma-separated). Empty by default → no alert.
 */
export function websiteLeadWhatsappNumbers(requested: unknown): string[] {
  const allowed = listEnv(process.env.WEBSITE_LEAD_WHATSAPP_NUMBERS).map((n) => n.replace(/\D/g, ''));
  return asList(requested)
    .map((n) => n.replace(/\D/g, ''))
    .filter((n) => n && allowed.includes(n));
}

// ---- acknowledgements sent by the server ----

/** At most 3 acknowledgement rounds per phone per day, whatever the IP. */
const allowAckForPhone = (phone: string): boolean => allowPublicHit(`ack:phone:${phone}`, 3, 24 * HOUR);

function smsUrl(phone: string, message: string, templateId: string | undefined): string {
  return `${process.env.SMS_API_URL}/${process.env.SMS_SENDER}/${phone}/${encodeURIComponent(message)}/TXT?apikey=${process.env.SMS_API_KEY}&dltentityid=${process.env.DLT_ENTITY_ID}&dlttempid=${templateId}`;
}

async function sendChatbotReceived(phone: string, name: string, service: string): Promise<void> {
  // Same template + text as /whatsapp/send-receive-message and /sms/sms-chatbot (non-OTP).
  await sendGoBuzzMessage({
    messaging_product: 'whatsapp', recipient_type: 'individual',
    to: formatGoBuzzNumber(phone), type: 'template',
    template: { name: 'chatbot_appointment_received', language: { code: 'en' }, components: [{ type: 'body', parameters: [
      { type: 'text', text: name },
      { type: 'text', text: service },
    ] }] },
  }).catch((e) => console.error('[public-ack] chatbot WhatsApp failed:', e?.message));
  const message = `Dear ${name}, We have received your request for ${service} from Rashtrotthana Hospital. Our team will get back to you shortly. Thank you for choosing us!`;
  await axios
    .get(smsUrl(phone, message, process.env.SMS_DLT_TE_ID_FOR_CHATBOT))
    .catch((e) => console.error('[public-ack] chatbot SMS failed:', e?.message));
}

/**
 * Patient acknowledgement for an anonymous website / chatbot booking. Uses the
 * saved appointment, never the request body. Never throws.
 */
export async function sendPublicBookingAck(
  appt: { patientName: string | null; prefix?: string | null; doctorName: string | null; phoneNumber: string | null },
  channel: 'website' | 'chatbot',
): Promise<void> {
  try {
    const phone = cleanIndianMobile(appt.phoneNumber);
    if (!phone || !allowAckForPhone(phone)) return;
    const plainName = cleanPersonName(appt.patientName) || 'Patient';

    if (channel === 'chatbot') {
      await sendChatbotReceived(phone, plainName, 'Appointment');
      return;
    }

    const fullName = `${cleanPrefix(appt.prefix)} ${plainName}`.trim();
    const doctorName = String(appt.doctorName ?? '');
    // Same template the website used to request via /whatsapp/send (status 'received').
    await sendGoBuzzMessage({
      messaging_product: 'whatsapp', recipient_type: 'individual',
      to: formatGoBuzzNumber(phone), type: 'template',
      template: { name: 'request_appt', language: { code: 'en' }, components: [{ type: 'body', parameters: [
        { type: 'text', text: fullName },
        { type: 'text', text: doctorName },
      ] }] },
    }).catch((e) => console.error('[public-ack] request_appt WhatsApp failed:', e?.message));
    // Same DLT text as /sms/send-sms 'received' (patient only).
    const message = `Namaste ${plainName},Thank you for choosing ${doctorName}. We have received your appointment request. Please note that appointments depend on the doctor's availability. If there are any changes to your appointment, we request your understanding. Our team will inform you and help you with the next available slot.
For any assistance, please contact us at 080 6923 9999.Regards,
Team Rashtrotthana
`;
    await axios
      .get(smsUrl(phone, message, process.env.SMS_DLT_TE_ID_FOR_RECEIVED))
      .catch((e) => console.error('[public-ack] received SMS failed:', e?.message));
  } catch (e) {
    console.error('[public-ack] booking ack failed:', (e as Error)?.message);
  }
}

const DOORSTEP_SERVICES = ['Pharmacy', 'Blood Sample Collection'];

/** Chatbot doorstep request (pharmacy / blood collection) acknowledgement. Never throws. */
export async function sendPublicDoorstepAck(contact: unknown, name: unknown, service: unknown): Promise<void> {
  try {
    const phone = cleanIndianMobile(contact);
    if (!phone || !allowAckForPhone(phone)) return;
    const svc = DOORSTEP_SERVICES.find((s) => s === String(service ?? '')) ?? 'Doorstep Service';
    await sendChatbotReceived(phone, cleanPersonName(name) || 'Patient', svc);
  } catch (e) {
    console.error('[public-ack] doorstep ack failed:', (e as Error)?.message);
  }
}
