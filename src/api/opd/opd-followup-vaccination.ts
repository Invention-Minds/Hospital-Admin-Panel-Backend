/**
 * Follow-up / Review and Vaccination entries on an OPD note.
 *
 *   followUp      '5 days' | '1 week' | '1 month' | '3 months' | custom text
 *   vaccinations  JSON array of { vaccine, givenOn: 'YYYY-MM-DD' }
 *
 * `undefined` = the body didn't send the field, so an update leaves the column
 * alone; `null` = cleared.
 */

const MAX_FOLLOW_UP = 100;
const MAX_VACCINE = 120;
const MAX_VACCINES = 50;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function followUpForSave(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const s = String(value).trim().slice(0, MAX_FOLLOW_UP);
  return s || null;
}

/** One row of the immunisation card: Age · Vaccine · Due · Given on · Brand · Batch & expiry · Signature. */
export interface VaccinationEntry {
  vaccine: string;
  age: string | null;
  dueDate: string | null;   // YYYY-MM-DD
  givenOn: string | null;   // YYYY-MM-DD
  brand: string | null;
  batchNo: string | null;
  expiry: string | null;    // YYYY-MM (or YYYY-MM-DD)
  signedBy: string | null;  // doctor's name
}

// ─── Print text (visit summary PDF) — same wording as the web prints ─────

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmtDate = (d: Date) => `${String(d.getUTCDate()).padStart(2, '0')} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;

/** 'YYYY-MM-DD' (or ISO) → a UTC calendar date, no timezone drift. */
function calendarDate(value: string | null | undefined): Date | null {
  const m = String(value ?? '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
}

/** "1 week" from the visit date → review date; null when the text isn't a period. */
export function followUpDueDate(followUp: string, visitDate: string | null | undefined): Date | null {
  const base = calendarDate(visitDate);
  const m = followUp.trim().toLowerCase().match(/^(\d+)\s*(day|days|d|week|weeks|wk|wks|w|month|months|mo|m|year|years|yr|yrs|y)$/);
  if (!base || !m) return null;
  const n = Number(m[1]);
  const d = new Date(base);
  switch (m[2][0]) {
    case 'd': d.setUTCDate(d.getUTCDate() + n); break;
    case 'w': d.setUTCDate(d.getUTCDate() + n * 7); break;
    case 'm': d.setUTCMonth(d.getUTCMonth() + n); break;
    default: d.setUTCFullYear(d.getUTCFullYear() + n);
  }
  return d;
}

/** "Review after 1 week (on 19 Dec 2026)"; custom text that isn't a period → "Review: <text>". */
export function followUpPrintText(followUp: string | null | undefined, visitDate: string | null | undefined): string | null {
  const f = (followUp ?? '').trim();
  if (!f) return null;
  const due = followUpDueDate(f, visitDate);
  return due ? `Review after ${f} (on ${fmtDate(due)})` : `Review: ${f}`;
}

/** Column headings of the printed vaccination table (same as the card). */
export const VACCINATION_COLUMNS = ['Age', 'Vaccine', 'Due date', 'Given on', 'Brand', 'Batch / Expiry', 'Signed by'];

const MONTH_ONLY = /^(\d{4})-(\d{2})$/;
const printDate = (v: string | null) => {
  const d = calendarDate(v);
  return d ? fmtDate(d) : '—';
};
const printMonth = (v: string | null) => {
  const m = String(v ?? '').match(MONTH_ONLY);
  if (m) return `${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
  const d = calendarDate(v);
  return d ? fmtDate(d) : '';
};

/** Stored JSON → table rows for the visit summary PDF; null when there are none. */
export function vaccinationPrintRows(stored: string | null | undefined): string[][] | null {
  const json = vaccinationsForSave(stored ?? null);
  if (!json) return null;
  const rows = JSON.parse(json) as VaccinationEntry[];
  return rows.map((v) => {
    const exp = printMonth(v.expiry);
    const batch = [v.batchNo, exp ? `Exp ${exp}` : ''].filter(Boolean).join(' · ');
    return [v.age || '—', v.vaccine, printDate(v.dueDate), printDate(v.givenOn), v.brand || '—', batch || '—', v.signedBy || '—'];
  });
}

const text = (raw: unknown, max: number): string | null => {
  const s = raw == null ? '' : String(raw).trim().slice(0, max);
  return s || null;
};
const isoDate = (raw: unknown): string | null => {
  const s = String(raw ?? '').trim();
  return ISO_DATE.test(s) ? s : null;
};
const monthOrDate = (raw: unknown): string | null => {
  const s = String(raw ?? '').trim();
  return MONTH_ONLY.test(s) || ISO_DATE.test(s) ? s : null;
};

/** Clean rows only (vaccine named; dates ISO or null), as the stored JSON string. */
export function vaccinationsForSave(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  let list: unknown = value;
  if (typeof value === 'string') {
    try { list = JSON.parse(value); } catch { return null; }
  }
  if (!Array.isArray(list)) return null;
  const rows: VaccinationEntry[] = [];
  for (const raw of list.slice(0, MAX_VACCINES)) {
    const r = (raw ?? {}) as Record<string, unknown>;
    const vaccine = text(r.vaccine, MAX_VACCINE);
    if (!vaccine) continue;
    rows.push({
      vaccine,
      age: text(r.age, 40),
      dueDate: isoDate(r.dueDate),
      givenOn: isoDate(r.givenOn),
      brand: text(r.brand, 80),
      batchNo: text(r.batchNo, 60),
      expiry: monthOrDate(r.expiry),
      signedBy: text(r.signedBy, 120),
    });
  }
  return rows.length ? JSON.stringify(rows) : null;
}
