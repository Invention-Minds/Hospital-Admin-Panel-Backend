/**
 * Doctors' notes for the dietitian, read-only: the admission's IPD (ward + ICU)
 * progress notes and the patient's recent OPD notes. Pure shaping helpers —
 * the controller loads the rows.
 */
import { splitPlan } from '../opd/opd-diagnosis';
import { legacyNoteSections } from '../opd/opd-mobile-note';

export type NoteLine = { label: string; value: string };

const DRAWN = '(drawn by hand — see the web record)';

/** A free-text value for display: blanks dropped, drawings named. */
function textOf(v: unknown): string {
  if (v == null) return '';
  const s = String(v).trim();
  return s.startsWith('data:') ? DRAWN : s;
}

const lines = (pairs: [string, unknown][]): NoteLine[] =>
  pairs.map(([label, v]) => ({ label, value: textOf(v) })).filter((l) => l.value);

type TemplateField = { key?: string; label?: string; type?: string; order?: number; rows?: string[]; columns?: string[] };

/** A template snapshot ({_schema, _values}) → labelled lines, in the author's order. */
export function templateLines(templatedValues: string | null | undefined): NoteLine[] {
  if (!templatedValues) return [];
  let schema: TemplateField[] = [];
  let values: Record<string, unknown> = {};
  try {
    const t = JSON.parse(templatedValues) as { _schema?: TemplateField[]; _values?: Record<string, unknown> };
    schema = Array.isArray(t._schema) ? t._schema : [];
    values = t._values ?? {};
  } catch {
    return [];
  }
  const ordered = schema.map((f, i) => ({ f, i })).sort((a, b) => (a.f.order ?? a.i) - (b.f.order ?? b.i) || a.i - b.i);
  const out: NoteLine[] = [];
  for (const { f } of ordered) {
    if (!f.key) continue;
    const raw = values[f.key];
    let value = '';
    if (Array.isArray(raw)) value = raw.map(String).filter(Boolean).join(', ');
    else if (typeof raw === 'boolean') value = raw ? 'Yes' : '';
    else if (raw && typeof raw === 'object') {
      const table = raw as Record<string, Record<string, unknown>>;
      value = Object.entries(table)
        .map(([row, cols]) => {
          const cells = Object.entries(cols ?? {}).filter(([, c]) => c != null && String(c).trim()).map(([col, c]) => `${col} ${c}`);
          return cells.length ? `${row}: ${cells.join(', ')}` : '';
        })
        .filter(Boolean)
        .join('; ');
    } else value = textOf(raw);
    if (value) out.push({ label: f.label || f.key, value });
  }
  return out;
}

type ProgressRow = {
  id: string; doctorName: string; subjective: string; objective: string; assessment: string; plan: string;
  nursingNotes?: string | null;
  vitalsBP?: string | null; vitalsHR?: string | null; vitalsTemp?: string | null; vitalsSpO2?: string | null; vitalsRR?: string | null;
};

export function shapeWardNote(n: ProgressRow & { date: Date }) {
  const vitals = [
    n.vitalsBP && `BP ${n.vitalsBP}`, n.vitalsHR && `HR ${n.vitalsHR}`, n.vitalsTemp && `Temp ${n.vitalsTemp}`,
    n.vitalsSpO2 && `SpO2 ${n.vitalsSpO2}`, n.vitalsRR && `RR ${n.vitalsRR}`,
  ].filter(Boolean).join(' · ');
  return {
    id: n.id,
    kind: 'ward' as const,
    at: n.date,
    doctorName: n.doctorName,
    vitals: vitals || null,
    lines: lines([['Subjective', n.subjective], ['Objective', n.objective], ['Assessment', n.assessment], ['Plan', n.plan], ['Nursing notes', n.nursingNotes]]),
  };
}

export function shapeIcuNote(n: ProgressRow & { noteDate: Date; icuDayNumber?: number | null; trajectory?: string | null }) {
  return {
    id: n.id,
    kind: 'icu' as const,
    at: n.noteDate,
    doctorName: n.doctorName,
    vitals: null,
    icuDay: n.icuDayNumber ?? null,
    trajectory: n.trajectory ?? null,
    lines: lines([['Subjective', n.subjective], ['Objective', n.objective], ['Assessment', n.assessment], ['Plan', n.plan]]),
  };
}

type OpdRow = {
  id: number; date?: string | null; doctorName?: string | null; consultant?: string | null; department?: string | null;
  history?: string | null; examination?: string | null; investigation?: string | null; treatmentPlan?: string | null;
  followUp?: string | null; noteTemplateId?: string | null; templatedValues?: string | null; createdAt?: Date | null;
};

/** OPDAssessment (the web OPD note) → display. A template note shows its fields. */
export function shapeOpdNote(a: OpdRow) {
  const { diagnosis, treatmentPlan } = splitPlan(a.treatmentPlan);
  const tpl = a.noteTemplateId ? templateLines(a.templatedValues) : [];
  return {
    id: `opd-${a.id}`,
    date: a.date ?? (a.createdAt ? a.createdAt.toISOString().slice(0, 10) : null),
    doctorName: a.doctorName || a.consultant || null,
    department: a.department ?? null,
    lines: [
      ...lines([['History', a.history], ['Examination', a.examination], ['Diagnosis', diagnosis], ['Investigation', a.investigation], ['Treatment plan', treatmentPlan]]),
      ...tpl,
      ...lines([['Follow-up', a.followUp]]),
    ],
  };
}

/** DoctorNote (older OPD notes: web Clinical Notes / earlier app) → display. */
export function shapeLegacyOpdNote(n: { id: number; date: string; templatedValues?: string | null; noteTemplateId?: string | null } & Record<string, unknown>, doctorName: string | null) {
  return {
    id: `dn-${n.id}`,
    date: n.date,
    doctorName,
    department: null,
    lines: [...legacyNoteSections(n), ...(n.noteTemplateId ? templateLines(n.templatedValues ?? null) : [])],
  };
}
