import type { Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import prisma from '../../service/prisma-client';
import { sendText, sendList, sendButtons, downloadMedia, markReadAndTyping, uploadMedia, sendDocument } from '../../service/gobuzz.service';
import {
  getRegisteredNumber, maskNumber, phoneMatchesPrn, createSecureLink, logRecordAccess,
} from '../../service/record-access.service';
import { buildRecordFile } from '../../service/record-builder.service';
import { openai } from '../../config/openai';
import { generateOtp, otpExpiry, sendOtpSms } from '../../service/otp-sms.service';
import { createComplaintRecord } from '../feedback/complaint.controller';
import { complaintHandlerUserIds } from '../feedback/complaint-sla.cron';
import {
  recordAppointmentEventSystem,
  slotSnapshot,
  subjectSnapshot,
} from '../../service/appointment-event';
import moment from 'moment-timezone';
import { sniffFileType, EXT_FOR_TYPE, randomToken } from '../../service/upload-safety';
import { timingSafeEqual } from '../../middleware/webhook-secret';

const TZ = 'Asia/Kolkata';
const istYmd = (d?: Date | string): string => moment(d).tz(TZ).format('YYYY-MM-DD');
const istWeekday = (ymd: string): string => moment.tz(ymd, 'YYYY-MM-DD', TZ).format('ddd').toLowerCase();

// ─── Patient ↔ Doctor WhatsApp bot ─────────────────────────────────────────
//
// Inbound webhook registered with GoBuzz as:
//   POST /api/callback/<GOBUZZ_WEBHOOK_KEY>/<wabanumber>
// The :apiKey path segment is a shared secret validated below.
//
// Flow (state machine, persisted in WhatsappBotSession):
//   (new)            → greet + ask PRN                       → AWAITING_PRN
//   AWAITING_PRN     → verify Patient.prn, list their docs   → AWAITING_DOCTOR
//   AWAITING_DOCTOR  → validate doctor pick, ask question    → AWAITING_QUESTION
//   AWAITING_QUESTION→ create WhatsappQuery, notify doctor   → IN_CONVERSATION
//   IN_CONVERSATION  → append follow-ups to the open query (or restart)
//
// The doctor reads/answers in the Hospital Admin Panel (see whatsapp-query.*).

const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24h customer-service window
const RESTART_WORDS = new Set(['hi', 'hello', 'menu', 'start', 'restart', 'hey', 'stop', 'cancel', 'exit', 'end', 'quit', 'bye', 'close', 'back']);

// Exit/restart intent → back to main menu. Matches exact keywords plus short
// phrases like "stop", "no stop this", "main menu", "go back".
function isExitIntent(t?: string): boolean {
  const s = (t ?? '').trim().toLowerCase();
  if (!s) return false;
  if (RESTART_WORDS.has(s)) return true;
  return /^(no\s+)?(stop|cancel|exit|quit|end|close|menu|main\s*menu|back|go\s*back|start\s*over)(\s+(this|it|chat|now|please|here))?$/.test(s);
}

// Helpline shown on misuse / off-topic / repeated failures.
const HELPLINE = process.env.WHATSAPP_HELPLINE_NUMBER || '+91 80 0000 0000';
const MAX_PRN_ATTEMPTS = 5;        // wrong PRNs before we stop and show helpline
const MAX_QUERIES_PER_DAY = 5;     // new queries per phone per day

// Hospital / emergency details (env-driven).
const HOSPITAL_NAME = process.env.HOSPITAL_NAME || 'our hospital';
const HOSPITAL_ADDRESS = process.env.HOSPITAL_ADDRESS || '';
const HOSPITAL_MAP = process.env.HOSPITAL_GOOGLE_MAP || '';
const EMERGENCY_NUMBER = process.env.HOSPITAL_EMERGENCY_NUMBER || HELPLINE;

// Media retention notice (deletion handled by the cleanup cron).
const MEDIA_RETENTION_DAYS = Number(process.env.WHATSAPP_MEDIA_RETENTION_DAYS) || 5;
const MEDIA_NOTE = `Note: Documents and images you send are stored securely for follow-up only and are deleted automatically after ${MEDIA_RETENTION_DAYS} days. If you need them later, please send them again.`;

// Doorstep services — free radius from the hospital.
const HOSPITAL_LAT = process.env.HOSPITAL_LAT ? Number(process.env.HOSPITAL_LAT) : null;
const HOSPITAL_LNG = process.env.HOSPITAL_LNG ? Number(process.env.HOSPITAL_LNG) : null;
const DOORSTEP_FREE_RADIUS_KM = Number(process.env.DOORSTEP_FREE_RADIUS_KM) || 5;

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

type InboundMedia = { id: string; type: string; mime?: string; filename?: string };
type InboundLocation = { lat: number; lng: number };
type Inbound = { from: string; text?: string; replyId?: string; media?: InboundMedia; location?: InboundLocation };

const MEDIA_TYPES = ['image', 'document', 'video', 'audio'];

function parseInbound(body: any): Inbound | null {
  const msg = body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
  if (!msg?.from) return null;
  if (msg.type === 'text') {
    return { from: msg.from, text: (msg.text?.body ?? '').trim() };
  }
  if (msg.type === 'interactive') {
    const ir = msg.interactive;
    if (ir?.type === 'button_reply') {
      return { from: msg.from, replyId: ir.button_reply?.id, text: ir.button_reply?.title };
    }
    if (ir?.type === 'list_reply') {
      return { from: msg.from, replyId: ir.list_reply?.id, text: ir.list_reply?.title };
    }
  }
  if (msg.type === 'location' && msg.location) {
    return { from: msg.from, location: { lat: Number(msg.location.latitude), lng: Number(msg.location.longitude) } };
  }
  if (MEDIA_TYPES.includes(msg.type)) {
    const m = msg[msg.type]; // msg.image | msg.document | msg.video | msg.audio
    if (m?.id) {
      const caption = (m.caption ?? '').trim();
      return {
        from: msg.from,
        text: caption || undefined,
        media: { id: m.id, type: msg.type, mime: m.mime_type, filename: m.filename },
      };
    }
  }
  return null;
}

const EXT_BY_MIME: Record<string, string> = {
  'application/pdf': '.pdf',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'video/mp4': '.mp4',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
};

/**
 * Extension + MIME for a downloaded file. Never taken from the sender's
 * filename — files land in the public /files folder, so a document named
 * `x.html` or `x.svg` would run as a page on our domain. PDFs/images/video are
 * typed from their bytes; audio by WhatsApp's MIME; anything else is stored as
 * `.bin` (served as a download, never rendered).
 */
function pickTypeAndExt(buffer: Buffer, mime?: string): { ext: string; mime: string } {
  const sniffed = sniffFileType(buffer);
  if (sniffed) return { ext: EXT_FOR_TYPE[sniffed], mime: sniffed };
  if (mime && mime.startsWith('audio/') && EXT_BY_MIME[mime]) return { ext: EXT_BY_MIME[mime], mime };
  return { ext: '.bin', mime: 'application/octet-stream' };
}

function mediaPlaceholder(media: InboundMedia): string {
  if (media.type === 'document') return `Document: ${media.filename ?? 'document'}`;
  if (media.type === 'image') return 'Image';
  return `Attachment (${media.type})`;
}

// Download from WhatsApp and persist under /files/whatsapp (local disk, same
// pattern as estimation PDFs). Returns the fields to store on the message.
type StoredMedia = { mediaUrl: string; mediaType: string; mediaMime?: string; fileName?: string };

async function ingestMedia(media: InboundMedia): Promise<StoredMedia | null> {
  // The id becomes part of a path on disk — accept only plain ids.
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(String(media.id ?? ''))) return null;
  const dl = await downloadMedia(media.id);
  if (!dl) return null;
  const storageDir = process.env.PDF_STORAGE_DIR || '/var/www/docminds/pdfs';
  const dir = path.join(storageDir, 'whatsapp');
  fs.mkdirSync(dir, { recursive: true });
  const { ext, mime } = pickTypeAndExt(dl.buffer, media.mime ?? dl.mime);
  // Random part: /files is public and media ids are not secret.
  const fileName = `${media.id}-${randomToken()}${ext}`;
  fs.writeFileSync(path.join(dir, fileName), dl.buffer);
  return {
    mediaUrl: `/files/whatsapp/${fileName}`,
    mediaType: media.type,
    mediaMime: mime,
    fileName: media.filename ?? fileName,
  };
}

// Abuse guard: number of queries this phone has already opened today.
async function queriesToday(phone: string): Promise<number> {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return prisma.whatsappQuery.count({ where: { patientPhone: phone, created_at: { gte: start } } });
}

// Distinct doctors who have consulted this PRN (own field or via patient relation).
async function doctorsForPrn(prn: number) {
  const appts = await prisma.appointment.findMany({
    where: { OR: [{ prnNumber: prn }, { patient: { prn } }], doctorId: { not: null } },
    select: { doctorId: true, doctorName: true },
    orderBy: { created_at: 'desc' },
  });
  const seen = new Map<number, string>();
  for (const a of appts) if (a.doctorId != null && !seen.has(a.doctorId)) seen.set(a.doctorId, a.doctorName);
  return [...seen.entries()].map(([id, name]) => ({ id, name }));
}

async function notifyDoctor(doctorId: number, queryId: number, prn: number, who: string, question: string) {
  const doctor = await prisma.doctor.findUnique({ where: { id: doctorId }, select: { userId: true } });
  await prisma.notification
    .create({
      data: {
        type: 'whatsapp_query',
        title: 'New WhatsApp patient query',
        message: `${who} (PRN ${prn}): "${question.slice(0, 140)}"`,
        status: 'unread',
        userId: doctor?.userId ?? undefined,
        entityId: queryId,
        entityType: 'WhatsappQuery',
        targetRole: 'doctor',
      },
    })
    .catch((e) => console.warn('[whatsapp-bot] notify failed:', (e as Error).message));
}

// ── Menus ──────────────────────────────────────────────────────────────────
async function sendMainMenu(to: string, greet = true): Promise<void> {
  await sendList(
    to,
    HOSPITAL_NAME,
    `${greet ? `Hello, and a warm welcome to ${HOSPITAL_NAME}! I'm your virtual assistant.\n` : ''}How can I help you today?`,
    'Main menu',
    [
      { id: 'APPT', title: 'Doctor Appointment' },
      { id: 'RECORDS', title: 'My Records' },
      { id: 'DOORSTEP', title: 'Doorstep Services' },
      { id: 'EMERGENCY', title: 'Emergency' },
      { id: 'ENQUIRY', title: 'Enquiry' },
      { id: 'OTHERS', title: 'Others' },
    ],
  );
}

async function sendEnquiryMenu(to: string): Promise<void> {
  await sendList(to, 'Enquiry', 'What is your enquiry about?', 'Choose', [
    { id: 'ENQ_REPORT', title: 'Report follow-up' },
    { id: 'ENQ_SURGERY', title: 'Surgery estimation' },
    { id: 'ENQ_INSURANCE', title: 'Insurance enquiry' },
    { id: 'ENQ_COMPLAINT', title: 'Raise a complaint' },
  ]);
}

async function sendEmergency(to: string): Promise<void> {
  let msg = `For emergencies, please call ${HOSPITAL_NAME} immediately:\nPhone: ${EMERGENCY_NUMBER}`;
  if (HOSPITAL_ADDRESS) msg += `\nAddress: ${HOSPITAL_ADDRESS}`;
  if (HOSPITAL_MAP) msg += `\nLocation: ${HOSPITAL_MAP}`;
  msg += `\n\nReply "menu" for other options.`;
  await sendText(to, msg);
}

// Map a reply-button/list id or typed text to a menu choice id.
function pickChoice(replyId: string | undefined, text: string | undefined, map: Record<string, string>): string | null {
  if (replyId && map[replyId.toUpperCase()] !== undefined) return replyId.toUpperCase();
  if (replyId && Object.values(map).includes(replyId)) return replyId; // id passed directly
  const t = (text ?? '').trim().toLowerCase();
  if (!t) return null;
  return map[t] ?? null;
}

const MAIN_MENU_MAP: Record<string, string> = {
  '1': 'APPT', appointment: 'APPT', doctor: 'APPT', appt: 'APPT',
  '2': 'DOORSTEP', doorstep: 'DOORSTEP', home: 'DOORSTEP',
  '3': 'EMERGENCY', emergency: 'EMERGENCY',
  '4': 'ENQUIRY', enquiry: 'ENQUIRY', enquire: 'ENQUIRY', inquiry: 'ENQUIRY',
  '5': 'OTHERS', other: 'OTHERS', others: 'OTHERS',
  '6': 'RECORDS', records: 'RECORDS', 'my records': 'RECORDS',
  APPT: 'APPT', DOORSTEP: 'DOORSTEP', EMERGENCY: 'EMERGENCY', ENQUIRY: 'ENQUIRY', OTHERS: 'OTHERS', RECORDS: 'RECORDS',
};
const ENQUIRY_MENU_MAP: Record<string, string> = {
  '1': 'ENQ_REPORT', report: 'ENQ_REPORT',
  '2': 'ENQ_SURGERY', surgery: 'ENQ_SURGERY', estimation: 'ENQ_SURGERY',
  '3': 'ENQ_INSURANCE', insurance: 'ENQ_INSURANCE',
  '4': 'ENQ_COMPLAINT', complaint: 'ENQ_COMPLAINT',
  ENQ_REPORT: 'ENQ_REPORT', ENQ_SURGERY: 'ENQ_SURGERY', ENQ_INSURANCE: 'ENQ_INSURANCE', ENQ_COMPLAINT: 'ENQ_COMPLAINT',
};

// ── Scratch (per-flow field collection) ─────────────────────────────────────
function readScratch(s: { scratch: string | null }): any {
  try { return s.scratch ? JSON.parse(s.scratch) : {}; } catch { return {}; }
}
async function mergeScratch(from: string, s: { scratch: string | null }, patch: Record<string, unknown>): Promise<any> {
  const next = { ...readScratch(s), ...patch };
  await prisma.whatsappBotSession.update({ where: { phone: from }, data: { scratch: JSON.stringify(next) } });
  return next;
}

// ── Generic OTP + consent (shared by all data-collecting flows) ─────────────
const CONSENT_TEXT =
  'Do you agree to share your personal information with the hospital and its authorized partners to provide the requested healthcare service and related support?';

const OTP_SERVICE_LABEL: Record<string, string> = {
  APPT: 'Doctor Appointment', REPORT: 'Report Followup', DOORSTEP: 'Doorstep Service',
  ENQ_SURGERY: 'Surgery Estimation', ENQ_INSURANCE: 'Insurance Enquiry', ENQ_COMPLAINT: 'Complaint', OTHERS: 'Enquiry',
};

async function startOtp(from: string, name: string, flow: string): Promise<void> {
  const otp = generateOtp();
  await prisma.whatsappBotSession.update({
    where: { phone: from },
    data: { state: 'OTP', otpCode: otp, otpExpiresAt: otpExpiry() },
  });
  const ok = await sendOtpSms(from, name || 'Patient', otp, OTP_SERVICE_LABEL[flow] || 'Service');
  await sendText(
    from,
    ok
      ? 'We have sent a 6-digit OTP to your number. Please enter it to continue (valid for 2 minutes). Reply "resend" for a new code.'
      : `We couldn't send the OTP right now. Please try again later or call ${HELPLINE}.`,
  );
}

async function askConsent(from: string): Promise<void> {
  await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'CONSENT' } });
  await sendButtons(from, CONSENT_TEXT, [
    { id: 'CONSENT_YES', title: 'I Agree' },
    { id: 'CONSENT_NO', title: 'I Do Not Agree' },
  ]);
}

// ── Appointment helpers ─────────────────────────────────────────────────────
function fmtSlot(totalMin: number): string {
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  const period = h >= 12 ? 'PM' : 'AM';
  let hh = h % 12;
  if (hh === 0) hh = 12;
  return `${String(hh).padStart(2, '0')}:${String(m).padStart(2, '0')} ${period}`;
}
function slotToMin(slot: string): number {
  const [time, period] = slot.trim().split(' ');
  let [h, m] = time.split(':').map(Number);
  if (period === 'PM' && h !== 12) h += 12;
  else if (period === 'AM' && h === 12) h = 0;
  return h * 60 + m;
}

// Free slots for a doctor on a YYYY-MM-DD date, in "hh:mm AM/PM" (same format as
// the booking UI), minus booked/confirmed/pending/unavailable; future-only today.
async function getFreeSlots(doctorId: number, dateISO: string): Promise<string[]> {
  const day = istWeekday(dateISO);
  const avail = await prisma.doctorAvailability.findFirst({ where: { doctorId, day } });
  if (!avail?.availableFrom?.includes('-')) return [];
  const [start, end] = avail.availableFrom.split('-');
  const step = avail.slotDuration || 20;
  const toMin = (s: string) => { const [h, m] = s.trim().split(':').map(Number); return h * 60 + m; };
  const startMin = toMin(start);
  const endMin = toMin(end);
  const all: string[] = [];
  for (let cur = startMin; cur < endMin; cur += step) all.push(fmtSlot(cur));

  const [booked, appts, unav] = await Promise.all([
    prisma.bookedSlot.findMany({ where: { doctorId, date: dateISO, complete: false }, select: { time: true } }),
    prisma.appointment.findMany({ where: { doctorId, date: dateISO, status: { in: ['pending', 'confirmed'] } }, select: { time: true } }),
    prisma.unavailableSlot.findMany({ where: { doctorId, date: dateISO }, select: { time: true } }),
  ]);
  const taken = new Set([...booked, ...appts, ...unav].map((x) => (x.time ?? '').trim()));
  let free = all.filter((s) => !taken.has(s));

  if (istYmd() === dateISO) {
    const nowIst = moment().tz(TZ);
    const nowMin = nowIst.hours() * 60 + nowIst.minutes();
    free = free.filter((s) => slotToMin(s) > nowMin);
  }
  return free.slice(0, 30); // paginated 9/page downstream
}

// Date list covers the next DATE_LIST_DAYS days (paged); anything later up to
// MAX_BOOKING_DAYS is typed in by the patient ("Pick a later date").
const DATE_LIST_DAYS = 30;
const MAX_BOOKING_DAYS = 90;

async function doctorWorkdays(doctorId: number): Promise<Set<string>> {
  const avails = await prisma.doctorAvailability.findMany({ where: { doctorId }, select: { day: true } });
  return new Set(avails.map((a) => (a.day ?? '').toLowerCase()).filter(Boolean));
}

// Bookable dates for a doctor (IST): only weekdays they're available, and
// excluding their leave / unavailable dates, over the next `horizonDays` days.
async function availableDates(doctorId: number, horizonDays = DATE_LIST_DAYS): Promise<{ id: string; title: string }[]> {
  const days = await doctorWorkdays(doctorId);
  const since = moment().tz(TZ).startOf('day').toDate();
  const horizon = moment().tz(TZ).add(horizonDays, 'days').endOf('day').toDate();
  const [unav, leave] = await Promise.all([
    prisma.unavailableDates.findMany({ where: { doctorId, date: { gte: since, lte: horizon } }, select: { date: true } }),
    prisma.leaveDates.findMany({ where: { doctorId, date: { gte: since, lte: horizon } }, select: { date: true } }),
  ]);
  const blocked = new Set([...unav, ...leave].map((x) => istYmd(x.date)));
  const out: { id: string; title: string }[] = [];
  for (let i = 0; i < horizonDays; i++) {
    const m = moment().tz(TZ).add(i, 'days');
    const ymd = m.format('YYYY-MM-DD');
    const wd = m.format('ddd').toLowerCase();
    if (days.size && !days.has(wd)) continue; // doctor not available that weekday
    if (blocked.has(ymd)) continue; // leave / unavailable
    out.push({ id: ymd, title: m.format('ddd, DD MMM') });
  }
  return out;
}

// Parse a typed date ("25/12/2026", "25-12-26", "25 Dec 2026", "25 Dec") into
// YYYY-MM-DD (IST). Without a year: this year, or next year if already past.
function parseTypedDate(input: string): string | null {
  const t = input.trim();
  const withYear = moment.tz(t, ['D/M/YYYY', 'D-M-YYYY', 'D.M.YYYY', 'D/M/YY', 'D-M-YY', 'D MMM YYYY', 'D MMMM YYYY', 'MMM D YYYY', 'MMMM D YYYY'], true, TZ);
  if (withYear.isValid()) return withYear.format('YYYY-MM-DD');
  const noYear = moment.tz(t, ['D/M', 'D-M', 'D MMM', 'D MMMM', 'MMM D', 'MMMM D'], true, TZ);
  if (!noYear.isValid()) return null;
  const today = moment().tz(TZ).startOf('day');
  noYear.year(today.year());
  if (noYear.isBefore(today)) noYear.add(1, 'year');
  return noYear.format('YYYY-MM-DD');
}

// Why a typed date can't be booked, or null if the doctor is available that day.
async function typedDateProblem(doctorId: number, ymd: string): Promise<string | null> {
  const day = moment.tz(ymd, 'YYYY-MM-DD', TZ);
  const today = moment().tz(TZ).startOf('day');
  const diff = day.diff(today, 'days');
  const label = day.format('ddd, DD MMM YYYY');
  if (diff < 0) return `${label} is in the past. Please type a future date.`;
  if (diff > MAX_BOOKING_DAYS) {
    return `Appointments can be booked up to ${MAX_BOOKING_DAYS} days ahead. Please type a date on or before ${today.clone().add(MAX_BOOKING_DAYS, 'days').format('DD/MM/YYYY')}.`;
  }
  const days = await doctorWorkdays(doctorId);
  if (days.size && !days.has(day.format('ddd').toLowerCase())) {
    return `The doctor is not available on ${day.format('dddd')}s. Please type another date.`;
  }
  const range = { gte: day.clone().startOf('day').toDate(), lte: day.clone().endOf('day').toDate() };
  const [unav, leave] = await Promise.all([
    prisma.unavailableDates.count({ where: { doctorId, date: range } }),
    prisma.leaveDates.count({ where: { doctorId, date: range } }),
  ]);
  if (unav + leave > 0) return `The doctor is not available on ${label}. Please type another date.`;
  return null;
}

// Paginated list. If everything fits (≤9) show it plainly. Otherwise page by 8
// and add "« Previous" (id PREV) / "Show more »" (id MORE) nav rows — 8 + 2 nav
// = WhatsApp's 10-row max. Item ids are stable, so selection works on any page.
const PAGE_SIZE = 8;
type ListItem = { id: string; title: string; description?: string };
// `lastRow` (optional) is appended after the final item — on the last page only.
async function sendPagedList(from: string, header: string, body: string, button: string, items: ListItem[], page: number, lastRow?: ListItem): Promise<void> {
  const toRow = (it: ListItem): ListItem => ({ id: it.id, title: it.title, ...(it.description ? { description: it.description } : {}) });
  if (items.length <= 9) {
    const rows = items.slice(0, 9).map(toRow);
    if (lastRow) rows.push(lastRow);
    await sendList(from, header, body, button, rows);
    return;
  }
  const start = page * PAGE_SIZE;
  const rows: ListItem[] = items.slice(start, start + PAGE_SIZE).map(toRow);
  if (page > 0) rows.unshift({ id: 'PREV', title: '« Previous' });
  if (start + PAGE_SIZE < items.length) rows.push({ id: 'MORE', title: 'Show more »' });
  else if (lastRow) rows.push(lastRow);
  await sendList(from, header, body, button, rows);
}

async function listDepartments() {
  return prisma.department.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } });
}
async function listDoctorsByDept(departmentId: number) {
  return prisma.doctor.findMany({ where: { departmentId, isActive: true }, select: { id: true, name: true }, orderBy: { name: 'asc' } });
}
async function sendDepartments(from: string, page = 0): Promise<void> {
  const deps = await listDepartments();
  if (!deps.length) { await sendText(from, `No departments are available right now. Please call ${HELPLINE}.`); return; }
  const items: ListItem[] = [{ id: 'DEPT_HELP', title: 'Not sure / Help me choose' }, ...deps.map((d) => ({ id: `DEP_${d.id}`, title: d.name }))];
  await sendPagedList(from, 'Select department', 'Choose the department, or let us suggest one.', 'Departments', items, page);
}
async function sendDoctorsForDept(from: string, departmentId: number, page = 0): Promise<void> {
  const docs = await listDoctorsByDept(departmentId);
  if (!docs.length) { await sendText(from, 'No doctors are available in that department right now. Reply "menu" to go back.'); return; }
  await sendPagedList(from, 'Select doctor', 'Choose your doctor.', 'Doctors', docs.map((d) => ({ id: `DOC_${d.id}`, title: d.name })), page);
}
function typedDatePrompt(): string {
  const example = moment().tz(TZ).add(45, 'days').format('DD/MM/YYYY');
  return `Please type the date you’d like, for example ${example}. You can book up to ${MAX_BOOKING_DAYS} days ahead.`;
}
async function sendDateOptions(from: string, doctorId: number, page = 0): Promise<void> {
  const dates = await availableDates(doctorId);
  if (!dates.length) {
    await sendText(from, `There are no available dates for this doctor in the next ${DATE_LIST_DAYS} days. ${typedDatePrompt()} Or call ${HELPLINE}.`);
    return;
  }
  await sendPagedList(from, 'Select date', 'Choose your preferred date.', 'Dates',
    dates.map((d) => ({ id: `DATE_${d.id}`, title: d.title })), page,
    { id: 'DATE_OTHER', title: 'Pick a later date' });
}
function slotItems(slots: string[]): ListItem[] {
  return slots.map((s, i) => ({ id: `SLOT_${i}`, title: s }));
}

// ── "Help me choose" — symptom-based department suggestion (text or voice) ───
const LANGS: { id: string; title: string; code: string }[] = [
  { id: 'LANG_en', title: 'English', code: 'en' },
  { id: 'LANG_kn', title: 'Kannada', code: 'kn' },
  { id: 'LANG_hi', title: 'Hindi', code: 'hi' },
  { id: 'LANG_ml', title: 'Malayalam', code: 'ml' },
  { id: 'LANG_ta', title: 'Tamil', code: 'ta' },
  { id: 'LANG_te', title: 'Telugu', code: 'te' },
];
async function sendLangList(from: string): Promise<void> {
  await sendList(from, 'Select language', 'Choose the language you’ll use to describe your problem.', 'Languages', LANGS.map((l) => ({ id: l.id, title: l.title })));
}

function matchMenuKeywords(input: string): string | null {
  const text = input.trim().toLowerCase();
  if (!text) return null;

  const emergencyKeywords = ['emergency', 'ambulance', 'accident', 'critical', 'bleeding', 'heart attack', 'chest pain'];
  if (emergencyKeywords.some(kw => text.includes(kw))) {
    return 'EMERGENCY';
  }

  const apptKeywords = [
    'pain', 'stomach', 'fever', 'cough', 'headache', 'vomit', 'cold', 'flu',
    'consult', 'doctor', 'appointment', 'booking', 'checkup', 'ill', 'sick', 'symptom'
  ];
  if (apptKeywords.some(kw => text.includes(kw))) {
    return 'APPT';
  }

  const doorstepKeywords = ['medicine', 'pharmacy', 'delivery', 'lab', 'test', 'pickup', 'sample', 'home care', 'doorstep'];
  if (doorstepKeywords.some(kw => text.includes(kw))) {
    return 'DOORSTEP';
  }

  const enquiryKeywords = ['insurance', 'bill', 'cost', 'price', 'complaint', 'report', 'enquiry', 'inquiry'];
  if (enquiryKeywords.some(kw => text.includes(kw))) {
    return 'ENQUIRY';
  }

  return `I couldn't understand your request. Can you please elaborate?`;
}

// Pick the best department for described symptoms (must be one of ours).
async function suggestDepartment(symptoms: string): Promise<{ id: number; name: string } | null> {
  const deps = await listDepartments();
  if (!deps.length || !process.env.OPENAI_API_KEY) return null;
  try {
    const r = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      temperature: 0,
      max_tokens: 20,
      messages: [
        { role: 'system', content: `You are a hospital triage assistant. From this department list, reply with EXACTLY one department name that best fits the patient's symptoms, nothing else. Departments: ${deps.map((d) => d.name).join(', ')}.` },
        { role: 'user', content: symptoms.slice(0, 800) },
      ],
    });
    const ans = (r.choices?.[0]?.message?.content ?? '').trim().toLowerCase();
    return deps.find((d) => d.name.toLowerCase() === ans) || deps.find((d) => ans.includes(d.name.toLowerCase())) || null;
  } catch (e) {
    console.warn('[whatsapp-bot] dept suggest failed:', (e as Error).message);
    return null;
  }
}

// Classify free-typed text into a top-level intent so we can route without a menu tap.
const INTENTS = ['APPT', 'RECORDS', 'DOORSTEP', 'EMERGENCY', 'ENQ_REPORT', 'ENQ_SURGERY', 'ENQ_INSURANCE', 'ENQ_COMPLAINT', 'OTHERS', 'GREETING', 'UNKNOWN'];
async function classifyIntent(text: string): Promise<string> {
  if (!process.env.OPENAI_API_KEY) return 'UNKNOWN';
  try {
    const r = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      temperature: 0,
      max_tokens: 8,
      messages: [
        {
          role: 'system',
          content: `Classify the patient's WhatsApp message into ONE code; reply with only the code.
APPT = book/reschedule a doctor appointment, consult, see/meet a doctor, follow-up visit
RECORDS = wants a COPY of their own records: report/prescription/consultation notes/discharge summary/visit history (download, send me, share my report)
DOORSTEP = home lab sample collection, or medicine/pharmacy home delivery
EMERGENCY = medical emergency, urgent help, ambulance
ENQ_REPORT = questions or clarification about their lab/investigation/test/scan report or results
ENQ_SURGERY = surgery cost / estimate / procedure enquiry
ENQ_INSURANCE = insurance / cashless / mediclaim enquiry
ENQ_COMPLAINT = complaint / grievance / dissatisfaction
OTHERS = a specific request fitting none of the above
GREETING = greeting, thanks, or small talk with no request
UNKNOWN = unclear`,
        },
        { role: 'user', content: text.slice(0, 400) },
      ],
    });
    const code = (r.choices?.[0]?.message?.content ?? '').trim().toUpperCase().replace(/[^A-Z_]/g, '');
    return INTENTS.includes(code) ? code : 'UNKNOWN';
  } catch (e) {
    console.warn('[whatsapp-bot] intent classify failed:', (e as Error).message);
    return 'UNKNOWN';
  }
}

// Transcribe a downloaded voice note in the patient's chosen language.
async function transcribeAudio(buffer: Buffer, langCode: string): Promise<string | null> {
  if (!process.env.OPENAI_API_KEY) return null;
  const dir = path.join(process.env.PDF_STORAGE_DIR || '/var/www/docminds/pdfs', 'whatsapp-tmp');
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `voice-${Date.now()}.ogg`);
  fs.writeFileSync(tmp, buffer);
  try {
    const t = await openai.audio.transcriptions.create({ file: fs.createReadStream(tmp), language: langCode, model: 'gpt-4o-mini-transcribe' });
    return (t as { text?: string }).text ?? '';
  } catch (e) {
    console.warn('[whatsapp-bot] transcribe failed:', (e as Error).message);
    return null;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

// Suggest a department from symptoms and move to doctor selection. Falls back to
// the full department list if nothing matched or the suggested dept has no doctors.
async function proceedWithSymptoms(from: string, symptoms: string): Promise<void> {
  const dept = await suggestDepartment(symptoms);
  const s = await prisma.whatsappBotSession.findUnique({ where: { phone: from } });
  if (!s) return;
  const docs = dept ? await listDoctorsByDept(dept.id) : [];
  if (!dept || !docs.length) {
    await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'APPT_DEPT' } });
    await sendText(from, dept
      ? `The suggested ${dept.name} department has no doctors available for booking right now. Please choose another department:`
      : 'I couldn’t find a suitable department. Please choose one:');
    await sendDepartments(from, 0);
    return;
  }
  await mergeScratch(from, s, { departmentId: dept.id, department: dept.name, _docPage: 0 });
  await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'APPT_DOCTOR' } });
  await sendText(from, `Based on what you described, we suggest the *${dept.name}* department. Please choose a doctor:`);
  await sendDoctorsForDept(from, dept.id, 0);
}

// Free follow-up eligibility = doctor(s) this PRN completed a visit with in the
// last 7 days. Empty array → not eligible. Follow-ups are only with these doctors.
async function recentVisitDoctors(prn: number): Promise<{ id: number; name: string; department: string }[]> {
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const appts = await prisma.appointment.findMany({
    where: { prnNumber: prn, status: 'completed', created_at: { gte: since }, doctorId: { not: null } },
    select: { doctorId: true, doctorName: true, department: true },
    orderBy: { created_at: 'desc' },
  });
  const seen = new Map<number, { name: string; department: string }>();
  for (const a of appts) if (a.doctorId != null && !seen.has(a.doctorId)) seen.set(a.doctorId, { name: a.doctorName, department: a.department });
  return [...seen.entries()].map(([id, v]) => ({ id, name: v.name, department: v.department }));
}

async function finalizeFlow(from: string, session: { flow: string | null; scratch: string | null }, now: Date): Promise<void> {
  const sc = readScratch(session);
  if (session.flow === 'APPT') {
    const appt = await prisma.appointment.create({
      data: {
        patientName: sc.name ?? 'WhatsApp Patient',
        phoneNumber: from,
        email: '',
        doctorId: sc.doctorId,
        doctorName: sc.doctorName ?? '',
        department: sc.department ?? '',
        date: sc.date,
        time: sc.slot,
        status: 'pending',
        requestVia: 'whatsapp',
        type: sc.type === 'followup' ? 'followup' : 'new',
        isNew: sc.type !== 'followup',
        isfollowup: sc.type === 'followup',
        prnNumber: sc.prn ?? undefined,
      },
    });
    // Lifecycle trail — actorType 'bot', since the patient drove this over
    // WhatsApp and no staff member touched it.
    await recordAppointmentEventSystem({
      appointmentId: appt.id,
      // The bot creates as 'pending' — the teleconsultation team confirms it.
      eventType: 'REQUESTED',
      to: slotSnapshot(appt),
      subject: subjectSnapshot(appt),
      actorType: 'bot',
      actorName: `whatsapp:${from}`,
      source: 'whatsapp-bot',
      payload: { flowType: sc.type ?? 'new' },
    });
    await prisma.notification
      .create({
        data: {
          type: 'whatsapp_appointment',
          title: 'New WhatsApp appointment request',
          message: `${sc.name} requested a ${sc.type === 'followup' ? 'free follow-up' : 'new visit'} with ${sc.doctorName} on ${sc.date} ${sc.slot}`,
          status: 'unread',
          entityId: appt.id,
          entityType: 'Appointment',
          targetRole: 'admin',
        },
      })
      .catch((e) => console.warn('[whatsapp-bot] appt notify failed:', (e as Error).message));
    await finishWithThanks(
      from,
      `Thank you, ${sc.name}. Your ${sc.type === 'followup' ? 'free follow-up' : 'appointment'} request with ${sc.doctorName} on ${moment.tz(sc.date, 'YYYY-MM-DD', TZ).format('ddd, DD MMM')} at ${sc.slot} has been received and is pending confirmation. Our teleconsultation team will call you shortly to confirm it.`,
    );
    return;
  }
  if (session.flow === 'REPORT') {
    const created = await prisma.whatsappQuery.create({
      data: {
        refNo: `TMP-${Date.now()}`,
        patientPhone: from,
        prn: sc.prn,
        patientName: sc.name ?? null,
        doctorId: sc.doctorId,
        doctorName: sc.doctorName ?? '',
        status: 'open',
        lastPatientMsgAt: now,
        messages: { create: { direction: 'IN', body: sc.bodyText ?? '', sender: sc.name ?? from, ...(sc.media ?? {}) } },
      },
    });
    const refNo = `Q-${10000 + created.id}`;
    await prisma.whatsappQuery.update({ where: { id: created.id }, data: { refNo } });
    await prisma.whatsappBotSession.update({
      where: { phone: from },
      data: { state: 'IN_CONVERSATION', flow: null, activeQueryId: created.id, scratch: null },
    });
    await notifyDoctor(sc.doctorId, created.id, sc.prn, sc.name ?? from, sc.bodyText ?? '');
    await sendText(
      from,
      `Your ${sc.hadMedia ? 'report' : 'question'} has been sent to ${sc.doctorName}. You’ll get the reply here on WhatsApp.\nReference: *${refNo}*${sc.hadMedia ? `\n\n${MEDIA_NOTE}` : ''}`,
    );
    return;
  }

  if (session.flow === 'DOORSTEP') {
    const serviceLabel = sc.serviceType === 'PHARMACY_DELIVERY' ? 'pharmacy delivery' : 'lab sample pickup';
    const created = await prisma.doorstepRequest.create({
      data: {
        refNo: `DS-${Date.now()}`,
        patientPhone: from,
        prn: sc.prn ?? undefined,
        patientName: sc.name ?? 'WhatsApp Patient',
        serviceType: sc.serviceType === 'PHARMACY_DELIVERY' ? 'PHARMACY_DELIVERY' : 'LAB_PICKUP',
        address: sc.address ?? '',
        details: sc.details ?? null,
        lat: sc.lat ?? null,
        lng: sc.lng ?? null,
        distanceKm: sc.distanceKm ?? null,
        withinFreeRadius: typeof sc.withinFreeRadius === 'boolean' ? sc.withinFreeRadius : null,
        status: 'pending',
        consentAt: now,
      },
    });
    const refNo = `DS-${10000 + created.id}`;
    await prisma.doorstepRequest.update({ where: { id: created.id }, data: { refNo } });
    await prisma.notification
      .create({
        data: {
          type: 'whatsapp_doorstep',
          title: 'New doorstep service request',
          message: `${sc.name} requested ${serviceLabel} — ${(sc.address ?? '').slice(0, 120)}`,
          status: 'unread',
          entityId: created.id,
          entityType: 'DoorstepRequest',
          targetRole: 'admin',
        },
      })
      .catch((e) => console.warn('[whatsapp-bot] doorstep notify failed:', (e as Error).message));
    let charge: string;
    if (sc.withinFreeRadius === true) charge = `You are within ${DOORSTEP_FREE_RADIUS_KM} km — this service is free.`;
    else if (sc.withinFreeRadius === false) charge = `You appear to be beyond ${DOORSTEP_FREE_RADIUS_KM} km, so a delivery charge may apply — our team will confirm.`;
    else charge = 'Our team will confirm any applicable charges.';
    await finishWithThanks(
      from,
      `Thank you, ${sc.name}. Your ${serviceLabel} request (${refNo}) has been received and is pending confirmation. ${charge} Our team will call you shortly to arrange it.`,
    );
    return;
  }

  if (session.flow === 'ENQ_SURGERY' || session.flow === 'ENQ_INSURANCE' || session.flow === 'OTHERS') {
    const isSurgery = session.flow === 'ENQ_SURGERY';
    const isInsurance = session.flow === 'ENQ_INSURANCE';
    const pageName = isSurgery ? 'WhatsApp - Surgery Estimation' : isInsurance ? 'WhatsApp - Insurance Enquiry' : 'WhatsApp - Others';
    const notes: Record<string, string> = {};
    if (sc.procedure) notes.procedure = sc.procedure;
    if (sc.insurance) notes.insurance = sc.insurance;
    if (sc.message) notes.message = sc.message;
    const cb = await prisma.callbackRequest.create({
      data: { name: sc.name ?? 'WhatsApp Patient', mobile: from, pageName, notes },
    });
    await prisma.notification
      .create({
        data: {
          type: 'whatsapp_enquiry',
          title: pageName,
          message: `${sc.name}: ${sc.procedure ?? sc.message ?? ''}${sc.insurance ? ` / ${sc.insurance}` : ''}`.slice(0, 200),
          status: 'unread',
          entityId: cb.id,
          entityType: 'CallbackRequest',
          targetRole: 'admin',
        },
      })
      .catch((e) => console.warn('[whatsapp-bot] enquiry notify failed:', (e as Error).message));
    const enquiryLabel = isSurgery ? 'surgery estimation enquiry' : isInsurance ? 'insurance enquiry' : 'enquiry';
    await finishWithThanks(from, `Thank you, ${sc.name}. Your ${enquiryLabel} has been received. Our team will call you back shortly.`);
    return;
  }

  if (session.flow === 'ENQ_COMPLAINT') {
    const c = await createComplaintRecord({
      description: sc.description ?? '',
      channel: 'whatsapp',
      patientPrn: sc.prn ? String(sc.prn) : null,
      patientName: sc.name ?? null,
    });
    // Per-handler bell; 'complaint_*' + 'Complaint:<id>' is what the FE bell
    // shows and deep-links (the old 'whatsapp_complaint' type was never shown).
    await (async () => {
      const handlerIds = await complaintHandlerUserIds();
      if (handlerIds.length === 0) return;
      await prisma.notification.createMany({
        data: handlerIds.map((userId) => ({
          type: 'complaint_raised',
          title: `New WhatsApp complaint · ${c.code}`,
          message: `[${c.severity.toUpperCase()}] ${(sc.description ?? '').slice(0, 150)}`,
          status: 'unread',
          entityId: 0,
          entityType: `Complaint:${c.id}`,
          userId,
        })),
      });
    })().catch((e) => console.warn('[whatsapp-bot] complaint notify failed:', (e as Error).message));
    await finishWithThanks(from, `Thank you, ${sc.name}. Your complaint (${c.code}) has been registered. Our team will follow up with you.`);
    return;
  }

  // Fallback.
  await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'MENU', flow: null, scratch: null } });
  await sendText(from, 'Done. Reply "menu" to see the options.');
  void now;
}

// Start a flow for a resolved intent/menu id. Returns false if not a known flow.
async function startFlow(from: string, intent: string): Promise<boolean> {
  switch (intent) {
    case 'EMERGENCY':
      await sendEmergency(from); // stays in MENU
      return true;
    case 'APPT':
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'APPT_TYPE', flow: 'APPT', scratch: null } });
      await sendButtons(from, 'Doctor Appointment — what would you like to book?', [{ id: 'NEW', title: 'New visit' }, { id: 'FOLLOWUP', title: 'Follow-up visit' }]);
      return true;
    case 'DOORSTEP':
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'DOORSTEP_SERVICE', flow: 'DOORSTEP', scratch: null } });
      await sendButtons(from, 'Doorstep Services — what do you need?', [{ id: 'LAB_PICKUP', title: 'Lab sample pickup' }, { id: 'PHARMACY_DELIVERY', title: 'Pharmacy delivery' }]);
      return true;
    case 'ENQUIRY':
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'MENU_ENQUIRY' } });
      await sendEnquiryMenu(from);
      return true;
    case 'ENQ_REPORT':
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'AWAITING_PRN', flow: 'REPORT', prn: null, doctorId: null, doctorName: null, activeQueryId: null, prnAttempts: 0, scratch: null } });
      await sendText(from, 'For a report follow-up, please reply with your *PRN* (Patient Registration Number).');
      return true;
    case 'ENQ_SURGERY':
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'ENQ_S_NAME', flow: 'ENQ_SURGERY', scratch: null } });
      await sendText(from, 'For a surgery estimation enquiry, please type your full name.');
      return true;
    case 'ENQ_INSURANCE':
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'ENQ_I_NAME', flow: 'ENQ_INSURANCE', scratch: null } });
      await sendText(from, 'For an insurance enquiry, please type your full name.');
      return true;
    case 'ENQ_COMPLAINT':
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'ENQ_C_NAME', flow: 'ENQ_COMPLAINT', scratch: null } });
      await sendText(from, 'To raise a complaint, please type your full name.');
      return true;
    case 'OTHERS':
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'OTHERS_NAME', flow: 'OTHERS', scratch: null } });
      await sendText(from, 'Sure — please type your full name.');
      return true;
    case 'RECORDS':
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'RECORDS_PRN', flow: 'RECORDS', scratch: null } });
      await sendText(from, 'To protect your privacy, medical records are shared only with the mobile number registered with your PRN.\n\nPlease enter your *PRN*.');
      return true;
    default:
      return false;
  }
}

const GREET_WORDS = new Set(['hi', 'hello', 'hey', 'hii', 'helo', 'menu', 'start', 'thanks', 'thank you', 'ok', 'okay']);

// AI fallback: understand free-typed text and start the matching flow.
// Returns true if it routed to a flow.
async function routeFreeText(from: string, text?: string): Promise<boolean> {
  const t = (text ?? '').trim();
  if (!t || GREET_WORDS.has(t.toLowerCase())) return false;
  const intent = await classifyIntent(t);
  if (intent === 'GREETING' || intent === 'UNKNOWN') return false;
  return startFlow(from, intent);
}

// Finish a one-shot flow: confirm + thank, then offer to continue.
async function finishWithThanks(from: string, confirmation: string): Promise<void> {
  await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'POST_DONE', flow: null, scratch: null } });
  await sendText(from, confirmation);
  await sendButtons(from, 'Is there anything else we can help you with?', [
    { id: 'ELSE_YES', title: 'Yes, show menu' },
    { id: 'ELSE_NO', title: 'No, thank you' },
  ]);
}

// ── My Records (OTP-verified, registered-number only) ───────────────────────
const VERIFY_TTL_MS = 15 * 60 * 1000; // verified session window

function recordsVerified(s: { verifiedPrn: number | null; verifiedUntil: Date | null }): boolean {
  return !!s.verifiedPrn && !!s.verifiedUntil && s.verifiedUntil > new Date();
}

// OTP is sent by SMS to the REGISTERED mobile (not the chatting WhatsApp number).
// That way a patient can use someone else's WhatsApp, and the registered phone
// doesn't need WhatsApp — they just need to receive the SMS.
async function startRecordsOtp(from: string, name: string, registeredNumber: string): Promise<void> {
  const otp = generateOtp();
  await prisma.whatsappBotSession.update({
    where: { phone: from },
    data: { state: 'RECORDS_OTP', otpCode: otp, otpExpiresAt: otpExpiry() },
  });
  const ok = await sendOtpSms(registeredNumber, name || 'Patient', otp, 'Medical Records');
  await sendText(
    from,
    ok
      ? `We have sent a 6-digit OTP by SMS to the registered mobile number ending in ${maskNumber(registeredNumber)}. Please enter it here to continue (valid for 2 minutes). Reply "resend" for a new code.`
      : `We couldn't send the OTP right now. Please try again later or call ${HELPLINE}.`,
  );
}

async function sendRecordsMenu(to: string): Promise<void> {
  await sendList(to, 'My Records', 'Which record would you like?', 'Records', [
    { id: 'REC_REPORTS', title: 'Reports' },
    { id: 'REC_OPD', title: 'Consultation notes' },
    { id: 'REC_RX', title: 'Prescriptions' },
    { id: 'REC_DISCHARGE', title: 'Discharge summary' },
    { id: 'REC_VISITS', title: 'Visit history' },
  ]);
}

type RecordRef = { ref: string; title: string };

async function fetchRecordItems(kind: string, prn: number): Promise<RecordRef[]> {
  const d = (x?: Date | null, f?: string | null) => (x ? new Date(x).toLocaleDateString('en-GB') : f ?? '-');
  if (kind === 'REC_REPORTS') {
    const rows = await prisma.investigationResult.findMany({
      where: { prn: String(prn), isDeleted: false },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    return rows.map((r) => ({ ref: String(r.id), title: `${r.testName} — ${d(r.reportedAt ?? r.createdAt)}` }));
  }
  if (kind === 'REC_OPD') {
    const rows = await prisma.doctorNote.findMany({ where: { prn }, orderBy: { createdAt: 'desc' }, take: 20 });
    return rows.map((r) => ({ ref: String(r.id), title: `Consultation — ${r.date || d(r.createdAt)}` }));
  }
  if (kind === 'REC_RX') {
    const rows = await prisma.prescription.findMany({ where: { prn: String(prn) }, orderBy: { createdAt: 'desc' }, take: 20 });
    return rows.map((r) => ({ ref: r.prescriptionId, title: `Prescription — ${r.prescribedDate || d(r.createdAt)}` }));
  }
  if (kind === 'REC_DISCHARGE') {
    const adms = await prisma.ipdAdmission.findMany({ where: { prn: String(prn) }, select: { id: true, admissionNo: true } });
    if (!adms.length) return [];
    const discharges = await prisma.ipdDischarge.findMany({
      where: { admissionId: { in: adms.map((a) => a.id) }, summaryStatus: { in: ['SIGNED', 'DELIVERED'] } },
      orderBy: { dischargeDate: 'desc' },
      take: 20,
    });
    return discharges.map((dis) => ({ ref: dis.admissionId, title: `Discharge — ${d(dis.dischargeDate)}` }));
  }
  return [];
}

/** Build the PDF, store it privately, mint an expiring link, and send both. */
async function deliverRecord(from: string, prn: number, patientName: string, kind: string, ref: string): Promise<boolean> {
  const built = await buildRecordFile(kind, ref, prn, patientName);
  if (!built) return false;
  const { filePath, fileName } = built;

  const { url } = await createSecureLink({ prn, kind, refId: ref, filePath, fileName });
  const mediaId = await uploadMedia(filePath);
  if (mediaId) {
    await sendDocument(from, mediaId, fileName, `${patientName} — PRN ${prn}`);
  }
  await sendText(from, `You can also view it online here (the link expires in 24 hours):\n${url}`);
  await logRecordAccess({ prn, phone: from, itemType: kind, itemRef: ref, action: 'sent' });
  return true;
}

async function sendVisitHistory(from: string, prn: number): Promise<void> {
  const appts = await prisma.appointment.findMany({
    where: { prnNumber: prn }, orderBy: { created_at: 'desc' }, take: 10,
    select: { doctorName: true, department: true, date: true, status: true },
  });
  const adms = await prisma.ipdAdmission.findMany({
    where: { prn: String(prn) }, orderBy: { admissionDate: 'desc' }, take: 5,
    select: { admissionNo: true, admissionDate: true, status: true },
  });
  const lines: string[] = [];
  if (appts.length) {
    lines.push('Recent OPD visits:');
    appts.forEach((a) => lines.push(`- ${a.date} · ${a.doctorName} (${a.department}) · ${a.status}`));
  }
  if (adms.length) {
    lines.push('', 'Admissions:');
    adms.forEach((a) => lines.push(`- ${a.admissionNo} · ${new Date(a.admissionDate).toLocaleDateString('en-GB')} · ${a.status}`));
  }
  await sendText(from, lines.length ? lines.join('\n') : 'No visit history found for this PRN.');
  await logRecordAccess({ prn, phone: from, itemType: 'REC_VISITS', action: 'listed' });
}

export const handleWebhook = async (req: Request, res: Response): Promise<void> => {
  // Validate shared secret in the URL path. Fails closed when the key is not
  // configured (it used to accept every caller), constant-time compare.
  const expectedKey = process.env.GOBUZZ_WEBHOOK_KEY;
  if (!expectedKey || !timingSafeEqual(String(req.params.apiKey ?? ''), expectedKey)) {
    res.status(expectedKey ? 401 : 503).send(expectedKey ? 'unauthorized' : 'not configured');
    return;
  }

  // Always 200 fast so GoBuzz doesn't retry; process best-effort.
  const inbound = parseInbound(req.body);
  res.status(200).send('ok');
  if (!inbound) return;

  // Mark read + show "typing…" while we work (concurrent, best-effort).
  const msgId = req.body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0]?.id;
  if (msgId) markReadAndTyping(msgId).catch(() => {});

  try {
    await routeMessage(inbound);
  } catch (err) {
    console.error('[whatsapp-bot] error:', err);
    sendText(inbound.from, 'Sorry, something went wrong. Please type "hi" to start again.').catch(() => { });
  }
};

async function routeMessage({ from, text, replyId, media, location }: Inbound): Promise<void> {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);

  let session = await prisma.whatsappBotSession.findUnique({ where: { phone: from } });

  // New or expired → show the main menu.
  if (!session || session.expiresAt < now) {
    session = await prisma.whatsappBotSession.upsert({
      where: { phone: from },
      create: { phone: from, state: 'MENU', lastInboundAt: now, expiresAt },
      update: { state: 'MENU', flow: null, prn: null, doctorId: null, doctorName: null, activeQueryId: null, prnAttempts: 0, scratch: null, otpCode: null, otpExpiresAt: null, consentAt: null, lastInboundAt: now, expiresAt },
    });
    await sendMainMenu(from, true);
    return;
  }

  await prisma.whatsappBotSession.update({ where: { phone: from }, data: { lastInboundAt: now, expiresAt } });

  // Global restart / stop shortcut → back to the main menu.
  if (isExitIntent(text)) {
    await prisma.whatsappBotSession.update({
      where: { phone: from },
      data: { state: 'MENU', flow: null, prn: null, doctorId: null, doctorName: null, activeQueryId: null, prnAttempts: 0, scratch: null, otpCode: null, otpExpiresAt: null, consentAt: null },
    });
    await sendMainMenu(from, false);
    return;
  }

  switch (session.state) {
    case 'MENU': {
      let choice = pickChoice(replyId, text, MAIN_MENU_MAP);
      if (!choice && text) {
        choice = matchMenuKeywords(text);
      }
      if (choice === 'EMERGENCY') { await sendEmergency(from); return; } // stays in MENU
      if (choice === 'ENQUIRY') {
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'MENU_ENQUIRY' } });
        await sendEnquiryMenu(from);
        return;
      }
      if (choice === 'APPT') {
        const scratchData = text && !replyId ? JSON.stringify({ symptoms: text }) : null;
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'APPT_TYPE', flow: 'APPT', scratch: scratchData } });
        await sendButtons(from, 'Doctor Appointment — what would you like to book?', [
          { id: 'NEW', title: 'New visit' },
          { id: 'FOLLOWUP', title: 'Follow-up visit' },
        ]);
        return;
      }
      if (choice === 'DOORSTEP') {
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'DOORSTEP_SERVICE', flow: 'DOORSTEP', scratch: null } });
        await sendButtons(from, 'Doorstep Services — what do you need?', [
          { id: 'LAB_PICKUP', title: 'Lab sample pickup' },
          { id: 'PHARMACY_DELIVERY', title: 'Pharmacy delivery' },
        ]);
        return;
      }
      if (choice === 'OTHERS') {
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'OTHERS_NAME', flow: 'OTHERS', scratch: null } });
        await sendText(from, 'Please type your full name.');
        return;
      }
      if (await routeFreeText(from, text)) return; // AI intent fallback
      await sendMainMenu(from, false); // unrecognised → re-show
      return;
    }

    case 'MENU_ENQUIRY': {
      const choice = pickChoice(replyId, text, ENQUIRY_MENU_MAP);
      if (choice === 'ENQ_REPORT') {
        await prisma.whatsappBotSession.update({
          where: { phone: from },
          data: { state: 'AWAITING_PRN', flow: 'REPORT', prn: null, doctorId: null, doctorName: null, activeQueryId: null, prnAttempts: 0 },
        });
        await sendText(from, 'For a report follow-up, please reply with your *PRN* (Patient Registration Number).');
        return;
      }
      if (choice === 'ENQ_SURGERY') {
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'ENQ_S_NAME', flow: 'ENQ_SURGERY', scratch: null } });
        await sendText(from, 'For a surgery estimation enquiry, please type your full name.');
        return;
      }
      if (choice === 'ENQ_INSURANCE') {
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'ENQ_I_NAME', flow: 'ENQ_INSURANCE', scratch: null } });
        await sendText(from, 'For an insurance enquiry, please type your full name.');
        return;
      }
      if (choice === 'ENQ_COMPLAINT') {
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'ENQ_C_NAME', flow: 'ENQ_COMPLAINT', scratch: null } });
        await sendText(from, 'To raise a complaint, please type your full name.');
        return;
      }
      if (await routeFreeText(from, text)) return; // AI intent fallback
      await sendEnquiryMenu(from);
      return;
    }

    case 'POST_DONE': {
      const c = pickChoice(replyId, text, { ELSE_YES: 'ELSE_YES', ELSE_NO: 'ELSE_NO', yes: 'ELSE_YES', '1': 'ELSE_YES', no: 'ELSE_NO', '2': 'ELSE_NO' });
      if (c === 'ELSE_NO') {
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'MENU', flow: null, scratch: null } });
        await sendText(from, `Thank you for contacting ${HOSPITAL_NAME}. Take care — message us anytime.`);
        return;
      }
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'MENU' } });
      if (c !== 'ELSE_YES' && (await routeFreeText(from, text))) return; // typed a new request
      await sendMainMenu(from, false);
      return;
    }

    // ── My Records (registered number + OTP required) ─────────────────────
    case 'RECORDS_PRN': {
      const digits = (text ?? '').replace(/\D/g, '');
      const prn = digits ? parseInt(digits, 10) : NaN;
      if (!prn || Number.isNaN(prn)) { await sendText(from, 'Please send a valid *PRN* (numbers only).'); return; }
      const pd = await prisma.patientDetails.findUnique({ where: { prn } });
      if (!pd) {
        const attempts = (session.prnAttempts ?? 0) + 1;
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { prnAttempts: attempts } });
        await sendText(from, attempts >= MAX_PRN_ATTEMPTS
          ? `We couldn't verify your PRN. Please call our helpline: ${HELPLINE}`
          : `No record found for PRN ${prn}. Please check it and send it again.`);
        return;
      }
      // Identity is proved by an OTP sent to the REGISTERED mobile (via SMS).
      // The chatting WhatsApp number may be someone else's; the registered
      // phone doesn't need WhatsApp. No number on file → we cannot verify.
      const registered = await getRegisteredNumber(prn);
      if (!registered) {
        await logRecordAccess({ prn, phone: from, itemType: 'list', action: 'denied' });
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'MENU', flow: null, scratch: null } });
        await sendText(from, `We don't have a mobile number registered with PRN ${prn}, so we can't verify your identity here. Please contact reception to update it, or call ${HELPLINE}.`);
        return;
      }
      // Audit when records are pulled from a phone other than the registered one.
      if (!(await phoneMatchesPrn(from, prn))) {
        await logRecordAccess({ prn, phone: from, itemType: 'list', action: 'listed', channel: 'whatsapp-other-device' });
      }
      await mergeScratch(from, session, { prn, name: pd.name, regNumber: registered });
      await startRecordsOtp(from, pd.name, registered);
      return;
    }

    case 'RECORDS_OTP': {
      const sc = readScratch(session);
      const entry = (text ?? '').trim();
      if (entry.toLowerCase() === 'resend') {
        const reg = sc.regNumber || (sc.prn ? await getRegisteredNumber(sc.prn) : null);
        if (!reg) { await sendText(from, `We can't resend the OTP. Please call ${HELPLINE}.`); return; }
        await startRecordsOtp(from, sc.name, reg);
        return;
      }
      if (!session.otpCode || !session.otpExpiresAt || session.otpExpiresAt < now) {
        await sendText(from, 'Your OTP has expired. Reply "resend" for a new code.');
        return;
      }
      if (entry.replace(/\D/g, '') !== session.otpCode) {
        await sendText(from, 'Incorrect OTP. Please re-enter it, or reply "resend".');
        return;
      }
      await prisma.whatsappBotSession.update({
        where: { phone: from },
        data: { otpCode: null, state: 'RECORDS_MENU', verifiedPrn: sc.prn, verifiedUntil: new Date(now.getTime() + VERIFY_TTL_MS) },
      });
      await sendText(from, `Verified. You can access your records for the next 15 minutes.`);
      await sendRecordsMenu(from);
      return;
    }

    case 'RECORDS_MENU': {
      if (!recordsVerified(session)) {
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'RECORDS_PRN' } });
        await sendText(from, 'Your verification has expired. Please enter your *PRN* again.');
        return;
      }
      const prn = session.verifiedPrn!;
      const sc = readScratch(session);
      const kind = pickChoice(replyId, text, {
        REC_REPORTS: 'REC_REPORTS', REC_OPD: 'REC_OPD', REC_RX: 'REC_RX', REC_DISCHARGE: 'REC_DISCHARGE', REC_VISITS: 'REC_VISITS',
        '1': 'REC_REPORTS', reports: 'REC_REPORTS', '2': 'REC_OPD', notes: 'REC_OPD',
        '3': 'REC_RX', prescriptions: 'REC_RX', '4': 'REC_DISCHARGE', discharge: 'REC_DISCHARGE',
        '5': 'REC_VISITS', visits: 'REC_VISITS',
      });
      if (!kind) { await sendRecordsMenu(from); return; }
      if (kind === 'REC_VISITS') { await sendVisitHistory(from, prn); await sendRecordsMenu(from); return; }

      const items = await fetchRecordItems(kind, prn);
      await logRecordAccess({ prn, phone: from, itemType: kind, action: 'listed' });
      if (!items.length) {
        await sendText(from, 'No documents of that type were found for your PRN.');
        await sendRecordsMenu(from);
        return;
      }
      await prisma.whatsappBotSession.update({
        where: { phone: from },
        data: { state: 'RECORDS_LIST', scratch: JSON.stringify({ ...sc, recKind: kind, _recItems: items, _recPage: 0 }) },
      });
      await sendPagedList(from, 'Select document', 'Choose the document you’d like to receive:', 'Documents',
        items.map((it) => ({ id: `REC_${it.ref}`, title: it.title })), 0);
      return;
    }

    case 'RECORDS_LIST': {
      if (!recordsVerified(session)) {
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'RECORDS_PRN' } });
        await sendText(from, 'Your verification has expired. Please enter your *PRN* again.');
        return;
      }
      const prn = session.verifiedPrn!;
      const sc = readScratch(session);
      const items: RecordRef[] = sc._recItems || [];
      const listRows = items.map((it) => ({ id: `REC_${it.ref}`, title: it.title }));
      if (replyId === 'MORE' || replyId === 'PREV') {
        const page = replyId === 'PREV' ? Math.max(0, (sc._recPage || 0) - 1) : (sc._recPage || 0) + 1;
        await mergeScratch(from, session, { _recPage: page });
        await sendPagedList(from, 'Select document', 'Choose the document you’d like to receive:', 'Documents', listRows, page);
        return;
      }
      let ref: string | undefined;
      if (replyId?.startsWith('REC_')) ref = replyId.slice(4);
      if (!ref && text) ref = items.find((it) => it.title.toLowerCase() === text.trim().toLowerCase())?.ref;
      if (!ref) {
        await sendPagedList(from, 'Select document', 'Please pick a document:', 'Documents', listRows, sc._recPage || 0);
        return;
      }
      await sendText(from, 'Preparing your document…');
      const ok = await deliverRecord(from, prn, sc.name ?? 'Patient', sc.recKind, ref);
      if (!ok) await sendText(from, `Sorry, we couldn't prepare that document. Please call ${HELPLINE}.`);
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'RECORDS_MENU' } });
      await sendRecordsMenu(from);
      return;
    }

    // ── Doctor Appointment flow ──────────────────────────────────────────
    case 'APPT_TYPE': {
      const c = pickChoice(replyId, text, {
        NEW: 'NEW', FOLLOWUP: 'FOLLOWUP', '1': 'NEW', new: 'NEW', '2': 'FOLLOWUP', follow: 'FOLLOWUP', followup: 'FOLLOWUP', 'follow-up': 'FOLLOWUP',
      });
      if (c !== 'NEW' && c !== 'FOLLOWUP') {
        if (await routeFreeText(from, text)) return; // they asked for a different service
        await sendButtons(from, 'Please choose:', [{ id: 'NEW', title: 'New visit' }, { id: 'FOLLOWUP', title: 'Follow-up visit' }]);
        return;
      }
      await mergeScratch(from, session, { type: c === 'FOLLOWUP' ? 'followup' : 'new' });
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'APPT_PRN' } });
      await sendText(from, c === 'FOLLOWUP'
        ? 'Please enter your *PRN* (required for a follow-up).'
        : 'Please enter your *PRN*, or reply "new" if this is your first visit.');
      return;
    }

    case 'APPT_PRN': {
      const sc = readScratch(session);
      const t = (text ?? '').trim().toLowerCase();
      if (t === 'new') {
        if (sc.type === 'followup') { await sendText(from, 'A follow-up needs an existing PRN. Please enter your PRN, or reply "menu".'); return; }
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'APPT_NAME' } });
        await sendText(from, 'Please type your full name.');
        return;
      }
      const prn = parseInt((text ?? '').replace(/\D/g, ''), 10);
      if (!prn || Number.isNaN(prn)) { await sendText(from, 'Please enter a valid PRN (numbers only), or reply "new".'); return; }
      const pd = await prisma.patientDetails.findUnique({ where: { prn } });
      if (!pd) { await sendText(from, `No record was found for PRN ${prn}. Please re-enter it, or reply "new" if this is your first visit.`); return; }
      if (sc.type === 'followup') {
        const fuDocs = await recentVisitDoctors(prn);
        if (!fuDocs.length) {
          await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'MENU', flow: null, scratch: null } });
          await sendText(from, 'A free follow-up applies only within 7 days of a completed visit, and we don’t see an eligible recent visit for this PRN. You can book a new visit instead. Reply "menu".');
          return;
        }
        await mergeScratch(from, session, { prn, name: pd.name, _fuDocPage: 0 });
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'APPT_FU_DOCTOR' } });
        await sendPagedList(from, 'Select doctor', 'Choose the doctor you consulted.', 'Doctors', fuDocs.map((d) => ({ id: `DOC_${d.id}`, title: d.name })), 0);
        return;
      }
      await mergeScratch(from, session, { prn, name: pd.name });
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'APPT_DEPT' } });
      await sendDepartments(from);
      return;
    }

    case 'APPT_NAME': {
      const name = (text ?? '').trim();
      if (name.length < 2) { await sendText(from, 'Please type your full name.'); return; }
      await mergeScratch(from, session, { name });
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'APPT_DEPT' } });
      await sendDepartments(from);
      return;
    }

    case 'APPT_DEPT': {
      if (replyId === 'MORE' || replyId === 'PREV') {
        const cur = readScratch(session)._deptPage || 0;
        const page = replyId === 'PREV' ? Math.max(0, cur - 1) : cur + 1;
        await mergeScratch(from, session, { _deptPage: page });
        await sendDepartments(from, page);
        return;
      }
      if (replyId === 'DEPT_HELP' || (text && ['help', 'not sure', 'help me choose'].includes(text.trim().toLowerCase()))) {
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'APPT_HELP_LANG' } });
        await sendLangList(from);
        return;
      }
      const deps = await listDepartments();
      let dep = replyId?.startsWith('DEP_') ? deps.find((d) => `DEP_${d.id}` === replyId) : undefined;
      if (!dep && text) dep = deps.find((d) => d.name.toLowerCase() === text.trim().toLowerCase());
      if (!dep) { await sendDepartments(from, readScratch(session)._deptPage || 0); return; }
      await mergeScratch(from, session, { departmentId: dep.id, department: dep.name, _docPage: 0 });
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'APPT_DOCTOR' } });
      await sendDoctorsForDept(from, dep.id, 0);
      return;
    }

    // "Help me choose" — language → symptoms (text/voice) → suggest department.
    case 'APPT_HELP_LANG': {
      const lang = (replyId ? LANGS.find((l) => l.id === replyId) : undefined)
        || (text ? LANGS.find((l) => l.title.toLowerCase() === text.trim().toLowerCase()) : undefined);
      if (!lang) { await sendLangList(from); return; }
      await mergeScratch(from, session, { helpLang: lang.code });
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'APPT_HELP_INPUT' } });
      await sendText(from, 'Please describe your symptoms. You can type them or send a voice message in your chosen language.');
      return;
    }

    case 'APPT_HELP_INPUT': {
      const sc = readScratch(session);
      const typed = (text ?? '').trim();
      if (typed) { await proceedWithSymptoms(from, typed); return; } // typed text — they already see it
      if (media && media.type === 'audio') {
        await sendText(from, 'Got your voice message. Processing it…');
        const dl = await downloadMedia(media.id);
        const transcript = (dl ? await transcribeAudio(dl.buffer, sc.helpLang || 'en') : null)?.trim();
        if (!transcript) { await sendText(from, 'Sorry, I couldn’t understand the audio. Please try again, or type your problem.'); return; }
        await mergeScratch(from, session, { symptoms: transcript });
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'APPT_HELP_CONFIRM' } });
        await sendButtons(from, `Here’s what I understood:\n\n"${transcript}"\n\nIs that correct?`, [
          { id: 'HELP_YES', title: 'Yes, proceed' },
          { id: 'HELP_NO', title: 'Re-record' },
        ]);
        return;
      }
      await sendText(from, 'Please type your problem, or send a voice message.');
      return;
    }

    case 'APPT_HELP_CONFIRM': {
      const c = pickChoice(replyId, text, {
        HELP_YES: 'HELP_YES', HELP_NO: 'HELP_NO', '1': 'HELP_YES', yes: 'HELP_YES', correct: 'HELP_YES',
        '2': 'HELP_NO', no: 'HELP_NO', 're-record': 'HELP_NO', rerecord: 'HELP_NO', redo: 'HELP_NO',
      });
      if (c === 'HELP_NO') {
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'APPT_HELP_INPUT' } });
        await sendText(from, 'No problem — please describe your problem again (type it or send a voice message).');
        return;
      }
      if (c !== 'HELP_YES') {
        await sendButtons(from, 'Please confirm:', [{ id: 'HELP_YES', title: 'Yes, proceed' }, { id: 'HELP_NO', title: 'Re-record' }]);
        return;
      }
      const symptoms = readScratch(session).symptoms || '';
      if (!symptoms) {
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'APPT_HELP_INPUT' } });
        await sendText(from, 'Please describe your problem again.');
        return;
      }
      await proceedWithSymptoms(from, symptoms);
      return;
    }

    case 'APPT_DOCTOR': {
      const sc = readScratch(session);
      if (replyId === 'MORE' || replyId === 'PREV') {
        const page = replyId === 'PREV' ? Math.max(0, (sc._docPage || 0) - 1) : (sc._docPage || 0) + 1;
        await mergeScratch(from, session, { _docPage: page });
        await sendDoctorsForDept(from, sc.departmentId, page);
        return;
      }
      const docs = await listDoctorsByDept(sc.departmentId);
      let doc = replyId?.startsWith('DOC_') ? docs.find((d) => `DOC_${d.id}` === replyId) : undefined;
      if (!doc && text) doc = docs.find((d) => d.name.toLowerCase() === text.trim().toLowerCase());
      if (!doc) { await sendDoctorsForDept(from, sc.departmentId, sc._docPage || 0); return; }
      await mergeScratch(from, session, { doctorId: doc.id, doctorName: doc.name, _datePage: 0 });
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'APPT_DATE' } });
      await sendDateOptions(from, doc.id);
      return;
    }

    // Follow-up: pick only from doctors recently consulted (no department step).
    case 'APPT_FU_DOCTOR': {
      const sc = readScratch(session);
      const fuDocs = await recentVisitDoctors(sc.prn);
      if (replyId === 'MORE' || replyId === 'PREV') {
        const page = replyId === 'PREV' ? Math.max(0, (sc._fuDocPage || 0) - 1) : (sc._fuDocPage || 0) + 1;
        await mergeScratch(from, session, { _fuDocPage: page });
        await sendPagedList(from, 'Select doctor', 'Choose the doctor you consulted.', 'Doctors', fuDocs.map((d) => ({ id: `DOC_${d.id}`, title: d.name })), page);
        return;
      }
      let doc = replyId?.startsWith('DOC_') ? fuDocs.find((d) => `DOC_${d.id}` === replyId) : undefined;
      if (!doc && text) doc = fuDocs.find((d) => d.name.toLowerCase() === text.trim().toLowerCase());
      if (!doc) {
        await sendPagedList(from, 'Select doctor', 'Please pick the doctor you consulted.', 'Doctors', fuDocs.map((d) => ({ id: `DOC_${d.id}`, title: d.name })), sc._fuDocPage || 0);
        return;
      }
      await mergeScratch(from, session, { doctorId: doc.id, doctorName: doc.name, department: doc.department ?? '', _datePage: 0 });
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'APPT_DATE' } });
      await sendDateOptions(from, doc.id);
      return;
    }

    case 'APPT_DATE': {
      const scd = readScratch(session);
      if (replyId === 'MORE' || replyId === 'PREV') {
        const page = replyId === 'PREV' ? Math.max(0, (scd._datePage || 0) - 1) : (scd._datePage || 0) + 1;
        await mergeScratch(from, session, { _datePage: page });
        await sendDateOptions(from, scd.doctorId, page);
        return;
      }
      if (replyId === 'DATE_OTHER') { await sendText(from, typedDatePrompt()); return; }
      let ymd: string | undefined = replyId?.startsWith('DATE_') ? replyId.slice(5) : undefined;
      if (!ymd && text) {
        ymd = (await availableDates(scd.doctorId)).find((d) => d.title.toLowerCase() === text.trim().toLowerCase())?.id;
        if (!ymd) {
          // Typed date (e.g. beyond the listed 30 days) — validate against the doctor's schedule.
          const typed = parseTypedDate(text);
          if (typed) {
            const problem = await typedDateProblem(scd.doctorId, typed);
            if (problem) { await sendText(from, problem); return; }
            ymd = typed;
          }
        }
      }
      if (!ymd) { await sendDateOptions(from, scd.doctorId, scd._datePage || 0); return; }
      const sc = await mergeScratch(from, session, { date: ymd, _datePage: 0 });
      const slots = await getFreeSlots(sc.doctorId, ymd);
      if (!slots.length) {
        await sendText(from, `There are no free slots for ${sc.doctorName} on ${moment.tz(ymd, 'YYYY-MM-DD', TZ).format('ddd, DD MMM')}. Please pick another date.`);
        await sendDateOptions(from, sc.doctorId);
        return;
      }
      await prisma.whatsappBotSession.update({
        where: { phone: from },
        data: { state: 'APPT_SLOT', scratch: JSON.stringify({ ...sc, _slots: slots, _slotPage: 0 }) },
      });
      await sendPagedList(from, 'Select time', 'Available slots:', 'Slots', slotItems(slots), 0);
      return;
    }

    case 'APPT_SLOT': {
      const sc = readScratch(session);
      const slots: string[] = sc._slots || [];
      if (replyId === 'MORE' || replyId === 'PREV') {
        const page = replyId === 'PREV' ? Math.max(0, (sc._slotPage || 0) - 1) : (sc._slotPage || 0) + 1;
        await mergeScratch(from, session, { _slotPage: page });
        await sendPagedList(from, 'Select time', 'Available slots:', 'Slots', slotItems(slots), page);
        return;
      }
      let slot: string | undefined;
      if (replyId?.startsWith('SLOT_')) slot = slots[parseInt(replyId.slice(5), 10)];
      if (!slot && text) slot = slots.find((s) => s.toLowerCase() === text.trim().toLowerCase());
      if (!slot) {
        await sendPagedList(from, 'Select time', 'Please pick a slot:', 'Slots', slotItems(slots), sc._slotPage || 0);
        return;
      }
      await mergeScratch(from, session, { slot });
      await startOtp(from, sc.name, 'APPT');
      return;
    }

    // ── Doorstep Services flow ───────────────────────────────────────────
    case 'DOORSTEP_SERVICE': {
      const c = pickChoice(replyId, text, {
        LAB_PICKUP: 'LAB_PICKUP', PHARMACY_DELIVERY: 'PHARMACY_DELIVERY',
        '1': 'LAB_PICKUP', lab: 'LAB_PICKUP', sample: 'LAB_PICKUP', pickup: 'LAB_PICKUP',
        '2': 'PHARMACY_DELIVERY', pharmacy: 'PHARMACY_DELIVERY', delivery: 'PHARMACY_DELIVERY', drugs: 'PHARMACY_DELIVERY',
      });
      if (c !== 'LAB_PICKUP' && c !== 'PHARMACY_DELIVERY') {
        if (await routeFreeText(from, text)) return; // they asked for a different service
        await sendButtons(from, 'Please choose a service:', [{ id: 'LAB_PICKUP', title: 'Lab sample pickup' }, { id: 'PHARMACY_DELIVERY', title: 'Pharmacy delivery' }]);
        return;
      }
      await mergeScratch(from, session, { serviceType: c });
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'DOORSTEP_PRN' } });
      await sendText(from, 'Please enter your *PRN*, or reply "new" if you are not registered.');
      return;
    }

    case 'DOORSTEP_PRN': {
      const t = (text ?? '').trim().toLowerCase();
      if (t === 'new') {
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'DOORSTEP_NAME' } });
        await sendText(from, 'Please type your full name.');
        return;
      }
      const prn = parseInt((text ?? '').replace(/\D/g, ''), 10);
      if (!prn || Number.isNaN(prn)) { await sendText(from, 'Please enter a valid PRN (numbers only), or reply "new".'); return; }
      const pd = await prisma.patientDetails.findUnique({ where: { prn } });
      if (!pd) { await sendText(from, `No record was found for PRN ${prn}. Please re-enter it, or reply "new".`); return; }
      await mergeScratch(from, session, { prn, name: pd.name });
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'DOORSTEP_ADDRESS' } });
      await sendText(from, 'Please type your full address (house/flat, street, area, landmark, pincode).');
      return;
    }

    case 'DOORSTEP_NAME': {
      const name = (text ?? '').trim();
      if (name.length < 2) { await sendText(from, 'Please type your full name.'); return; }
      await mergeScratch(from, session, { name });
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'DOORSTEP_ADDRESS' } });
      await sendText(from, 'Please type your full address (house/flat, street, area, landmark, pincode).');
      return;
    }

    case 'DOORSTEP_ADDRESS': {
      const address = (text ?? '').trim();
      if (address.length < 6) { await sendText(from, 'Please type your full address.'); return; }
      await mergeScratch(from, session, { address });
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'DOORSTEP_LOCATION' } });
      await sendText(from, `You can also share your location pin (Attach → Location) so we can check whether you're eligible for the free service (within ${DOORSTEP_FREE_RADIUS_KM} km). Or reply "skip".`);
      return;
    }

    case 'DOORSTEP_LOCATION': {
      if (location && HOSPITAL_LAT != null && HOSPITAL_LNG != null) {
        const km = Math.round(haversineKm(HOSPITAL_LAT, HOSPITAL_LNG, location.lat, location.lng) * 10) / 10;
        await mergeScratch(from, session, { lat: location.lat, lng: location.lng, distanceKm: km, withinFreeRadius: km <= DOORSTEP_FREE_RADIUS_KM });
      } else if (location) {
        // Got a pin but hospital coords aren't configured — store it, leave eligibility unknown.
        await mergeScratch(from, session, { lat: location.lat, lng: location.lng });
      } else if ((text ?? '').trim().toLowerCase() !== 'skip') {
        await sendText(from, 'Please share your location pin, or reply "skip".');
        return;
      }
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'DOORSTEP_DETAILS' } });
      await sendText(from, 'Any additional details for our team? Type them, or reply "skip".');
      return;
    }

    case 'DOORSTEP_DETAILS': {
      const sc = readScratch(session);
      const t = (text ?? '').trim();
      if (t && t.toLowerCase() !== 'skip') await mergeScratch(from, session, { details: t });
      await startOtp(from, sc.name, 'DOORSTEP');
      return;
    }

    // ── Enquiry: Surgery estimation ──────────────────────────────────────
    case 'ENQ_S_NAME': {
      const name = (text ?? '').trim();
      if (name.length < 2) { await sendText(from, 'Please type your full name.'); return; }
      await mergeScratch(from, session, { name });
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'ENQ_S_PROC' } });
      await sendText(from, 'Which surgery or procedure is this enquiry about?');
      return;
    }
    case 'ENQ_S_PROC': {
      const proc = (text ?? '').trim();
      if (proc.length < 2) { await sendText(from, 'Please type the surgery or procedure name.'); return; }
      const sc = await mergeScratch(from, session, { procedure: proc });
      await startOtp(from, sc.name, 'ENQ_SURGERY');
      return;
    }

    // ── Enquiry: Insurance ───────────────────────────────────────────────
    case 'ENQ_I_NAME': {
      const name = (text ?? '').trim();
      if (name.length < 2) { await sendText(from, 'Please type your full name.'); return; }
      await mergeScratch(from, session, { name });
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'ENQ_I_PROC' } });
      await sendText(from, 'Which surgery or procedure is this for?');
      return;
    }
    case 'ENQ_I_PROC': {
      const proc = (text ?? '').trim();
      if (proc.length < 2) { await sendText(from, 'Please type the surgery or procedure name.'); return; }
      await mergeScratch(from, session, { procedure: proc });
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'ENQ_I_PLAN' } });
      await sendText(from, 'Please share your insurance provider and plan details.');
      return;
    }
    case 'ENQ_I_PLAN': {
      const plan = (text ?? '').trim();
      if (plan.length < 2) { await sendText(from, 'Please type your insurance provider and plan.'); return; }
      const sc = await mergeScratch(from, session, { insurance: plan });
      await startOtp(from, sc.name, 'ENQ_INSURANCE');
      return;
    }

    // ── Enquiry: Complaint ───────────────────────────────────────────────
    case 'ENQ_C_NAME': {
      const name = (text ?? '').trim();
      if (name.length < 2) { await sendText(from, 'Please type your full name.'); return; }
      await mergeScratch(from, session, { name });
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'ENQ_C_DESC' } });
      await sendText(from, 'Please describe your complaint.');
      return;
    }
    case 'ENQ_C_DESC': {
      const desc = (text ?? '').trim();
      if (desc.length < 3) { await sendText(from, 'Please describe your complaint in a little more detail.'); return; }
      const sc = await mergeScratch(from, session, { description: desc });
      await startOtp(from, sc.name, 'ENQ_COMPLAINT');
      return;
    }

    // ── Others (free text) ───────────────────────────────────────────────
    case 'OTHERS_NAME': {
      const name = (text ?? '').trim();
      if (name.length < 2) { await sendText(from, 'Please type your full name.'); return; }
      await mergeScratch(from, session, { name });
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'OTHERS_MSG' } });
      await sendText(from, 'Please type your message or request.');
      return;
    }
    case 'OTHERS_MSG': {
      const msg = (text ?? '').trim();
      if (msg.length < 2) { await sendText(from, 'Please type your message.'); return; }
      const sc = await mergeScratch(from, session, { message: msg });
      await startOtp(from, sc.name, 'OTHERS');
      return;
    }

    // ── Generic OTP + consent (shared) ───────────────────────────────────
    case 'OTP': {
      const entry = (text ?? '').trim();
      const sc = readScratch(session);
      if (entry.toLowerCase() === 'resend') { await startOtp(from, sc.name, session.flow || ''); return; }
      if (!session.otpCode || !session.otpExpiresAt || session.otpExpiresAt < now) {
        await sendText(from, 'Your OTP has expired. Reply "resend" for a new code.');
        return;
      }
      if (entry.replace(/\D/g, '') !== session.otpCode) {
        await sendText(from, 'Incorrect OTP. Please re-enter it, or reply "resend".');
        return;
      }
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { otpCode: null } });
      await askConsent(from);
      return;
    }

    case 'CONSENT': {
      const choice = pickChoice(replyId, text, {
        CONSENT_YES: 'CONSENT_YES', CONSENT_NO: 'CONSENT_NO', '1': 'CONSENT_YES', yes: 'CONSENT_YES', agree: 'CONSENT_YES', '2': 'CONSENT_NO', no: 'CONSENT_NO',
      });
      if (choice === 'CONSENT_NO') {
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'MENU', flow: null, scratch: null } });
        await sendText(from, 'Understood. Without your consent, we can’t process this request. Reply "menu" anytime.');
        return;
      }
      if (choice !== 'CONSENT_YES') { await askConsent(from); return; }
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { consentAt: now } });
      await finalizeFlow(from, session, now);
      return;
    }

    case 'AWAITING_PRN': {
      const digits = (text ?? '').replace(/\D/g, '');
      const prn = digits ? parseInt(digits, 10) : NaN;
      if (!prn || Number.isNaN(prn)) {
        await sendText(from, 'Please send a valid *PRN* (numbers only), e.g. 98432.');
        return;
      }
      const patient = await prisma.patientDetails.findUnique({ where: { prn } });
      if (!patient) {
        const attempts = (session.prnAttempts ?? 0) + 1;
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { prnAttempts: attempts } });
        if (attempts >= MAX_PRN_ATTEMPTS) {
          await sendText(from, `We couldn't verify your PRN after several attempts. Please call our helpline: ${HELPLINE}`);
        } else {
          await sendText(from, `No record found for PRN ${prn}. Please check it and send it again, or contact reception.`);
        }
        return;
      }
      const docs = await doctorsForPrn(prn);
      if (docs.length === 0) {
        await sendText(from, `Hi ${patient.name}, we couldn’t find a consulting doctor for PRN ${prn}. Please call our helpline: ${HELPLINE}`);
        return;
      }
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'AWAITING_DOCTOR', prn, prnAttempts: 0 } });
      await sendList(
        from,
        'Select a doctor',
        `We found your record, ${patient.name}.\nWhich doctor would you like to connect with?`,
        'Choose doctor',
        docs.map((d) => ({ id: String(d.id), title: d.name })),
      );
      return;
    }

    case 'AWAITING_DOCTOR': {
      if (!session.prn) {
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'AWAITING_PRN' } });
        await sendText(from, 'Please resend your *PRN*.');
        return;
      }
      const docs = await doctorsForPrn(session.prn);
      // Accept the list-reply id, or a typed name match.
      let picked = replyId ? docs.find((d) => String(d.id) === replyId) : undefined;
      if (!picked && text) picked = docs.find((d) => d.name.toLowerCase() === text.toLowerCase());
      if (!picked) {
        await sendList(
          from,
          'Select a doctor',
          'Please pick a doctor from the list.',
          'Choose doctor',
          docs.map((d) => ({ id: String(d.id), title: d.name })),
        );
        return;
      }
      await prisma.whatsappBotSession.update({
        where: { phone: from },
        data: { state: 'AWAITING_QUESTION', doctorId: picked.id, doctorName: picked.name },
      });
      await sendText(from, `Please type your question about your investigation report for *${picked.name}*.`);
      return;
    }

    case 'AWAITING_QUESTION': {
      const question = (text ?? '').trim();
      if (!question && !media) {
        await sendText(from, 'Please type your question, or attach your report (PDF/image).');
        return;
      }
      if (!session.prn || !session.doctorId) {
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'AWAITING_PRN' } });
        await sendText(from, 'Your session has expired. Please send your *PRN* again.');
        return;
      }
      // Abuse guard: cap new queries per phone per day.
      if (await queriesToday(from) >= MAX_QUERIES_PER_DAY) {
        await sendText(from, `You've reached today's limit for new queries. For urgent help, please call ${HELPLINE}.`);
        return;
      }
      const patient = await prisma.patientDetails.findUnique({ where: { prn: session.prn } });
      const stored = media ? await ingestMedia(media) : null;
      const bodyText = question || (media ? mediaPlaceholder(media) : '');
      // Collect the submission, then verify (OTP) + consent before creating the query.
      await mergeScratch(from, session, {
        prn: session.prn,
        doctorId: session.doctorId,
        doctorName: session.doctorName,
        name: patient?.name ?? from,
        bodyText,
        media: stored,
        hadMedia: !!media,
      });
      await startOtp(from, patient?.name ?? '', 'REPORT');
      return;
    }

    case 'IN_CONVERSATION': {
      const followUp = (text ?? '').trim();
      if (!followUp && !media) return;
      if (!session.activeQueryId) {
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'AWAITING_PRN' } });
        await sendText(from, 'Please reply with your *PRN* to start a new query.');
        return;
      }
      const q = await prisma.whatsappQuery.findUnique({ where: { id: session.activeQueryId } });
      if (!q || q.status === 'closed') {
        await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'AWAITING_PRN', activeQueryId: null } });
        await sendText(from, 'That conversation is closed. Reply with your *PRN* to start a new query.');
        return;
      }
      const stored = media ? await ingestMedia(media) : null;
      const bodyText = followUp || (media ? mediaPlaceholder(media) : '');
      await prisma.whatsappQueryMessage.create({
        data: { queryId: q.id, direction: 'IN', body: bodyText, sender: q.patientName ?? from, ...(stored ?? {}) },
      });
      await prisma.whatsappQuery.update({ where: { id: q.id }, data: { status: 'open', lastPatientMsgAt: now } });
      await notifyDoctor(q.doctorId, q.id, q.prn, q.patientName ?? from, bodyText);
      await sendText(from, `Your message has been added to your conversation with ${q.doctorName} (${q.refNo}). Reply "menu" or "stop" to end it.${media ? `\n\n${MEDIA_NOTE}` : ''}`);
      return;
    }

    default: {
      await prisma.whatsappBotSession.update({ where: { phone: from }, data: { state: 'MENU', flow: null } });
      await sendMainMenu(from, false);
    }
  }
}

// Delivery-status callback (sent/delivered/read/failed). Logged only for now.
export const handleDeliveryStatus = async (req: Request, res: Response): Promise<void> => {
  const statusData = req.body?.entry?.[0]?.changes?.[0]?.value?.statuses?.[0];
  if (!statusData) {
    res.status(400).json({ message: 'Invalid delivery status payload' });
    return;
  }
  console.log(`📬 Delivery: ${statusData.id} → ${statusData.status} (${statusData.recipient_id})`);
  res.status(200).send('Delivery status received');
};
