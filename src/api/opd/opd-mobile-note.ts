/**
 * Doctor app ↔ OPDAssessment — the same record the web's OPD note form writes
 * (the web retired DoctorNote as a capture screen). Pure helpers, no Prisma,
 * so the mapping can be unit-tested: the controller loads/saves the rows.
 *
 * The app sends one body; it becomes the web form's field names, which
 * mapOpdFormToColumns (opd.controller) turns into columns, so web and app
 * save a note exactly the same way.
 */
import { splitPlan } from './opd-diagnosis';

export const SECTION_KEYS = ['history', 'examination', 'diagnosis', 'investigation', 'treatmentPlan'] as const;
export type SectionKey = (typeof SECTION_KEYS)[number];

export const VITAL_KEYS = ['height', 'weight', 'hr', 'rr', 'pulse', 'bp', 'temp', 'spo2'] as const;
export type VitalKey = (typeof VITAL_KEYS)[number];

export type AssessmentExtras = {
  dietType: string;
  enteralFeed: string;
  npo: boolean;
  allergies: string;
  painScore: string;
  otherScreening: boolean;
  counsellingImplants: boolean;
};

const PAIN_SCORES = ['0', '1-3', '4-7', '8-10'];

type AssessmentRow = {
  id: number;
  height?: string | null; weight?: string | null;
  hr?: string | null; rr?: string | null; pulse?: string | null; bp?: string | null; temp?: string | null; spo2?: string | null;
  oralDiet?: string | null; enteralFeed?: string | null; npo?: boolean | null; allergies?: string | null;
  painScore?: string | null; screeningReq?: boolean | null; implantCounsel?: boolean | null;
  history?: string | null; examination?: string | null; investigation?: string | null; treatmentPlan?: string | null;
  followUp?: string | null; vaccinations?: string | null;
  noteTemplateId?: string | null; templatedValues?: string | null;
  updatedAt?: Date | null; createdAt?: Date | null;
};

/** A drawn (canvas) web section can't be edited as text on the phone. */
const isDrawing = (v: string | null | undefined) => typeof v === 'string' && v.startsWith('data:');

function parseVaccinationList(stored: string | null | undefined): unknown[] {
  if (!stored) return [];
  try {
    const v = JSON.parse(stored);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/**
 * App 1.0.0 (live on both stores) still sends and reads the old DoctorNote
 * section names. Until every doctor is on 1.0.1+, a body with only those names
 * is mapped onto the five OPDAssessment sections, and every note is echoed back
 * under them too. Round trip is stable: what 1.0 reads back, it saves unchanged.
 */
export const LEGACY_FIELD_KEYS = ['chiefComplaints', 'diagnosis', 'generalExamination', 'clinicalNotes', 'advice', 'cvs', 'rs', 'cns', 'pa'] as const;
type LegacyKey = (typeof LEGACY_FIELD_KEYS)[number];
const LEGACY_SYSTEMS: [LegacyKey, string][] = [['cvs', 'CVS'], ['rs', 'RS'], ['cns', 'CNS'], ['pa', 'P/A']];

/** Old (1.0) section names → the five sections; null when the body is the current shape. */
export function legacyFieldsToSections(f: Record<string, unknown> | undefined): Partial<Record<SectionKey, string>> | null {
  if (!f || typeof f !== 'object') return null;
  if ((['history', 'examination', 'investigation', 'treatmentPlan'] as const).some((k) => k in f)) return null;
  if (!LEGACY_FIELD_KEYS.some((k) => k !== 'diagnosis' && k in f)) return null;
  const s = (k: LegacyKey) => (typeof f[k] === 'string' ? (f[k] as string).trim() : undefined);
  const join = (parts: (string | undefined)[]) => parts.filter((p) => p).join('\n');
  const out: Partial<Record<SectionKey, string>> = {};
  if (s('chiefComplaints') !== undefined || s('clinicalNotes') !== undefined) {
    out.history = join([s('chiefComplaints'), s('clinicalNotes') ? `Notes: ${s('clinicalNotes')}` : undefined]);
  }
  if (s('generalExamination') !== undefined || LEGACY_SYSTEMS.some(([k]) => s(k) !== undefined)) {
    out.examination = join([s('generalExamination'), ...LEGACY_SYSTEMS.map(([k, label]) => (s(k) ? `${label}: ${s(k)}` : undefined))]);
  }
  if (s('diagnosis') !== undefined) out.diagnosis = s('diagnosis');
  if (s('advice') !== undefined) out.treatmentPlan = s('advice');
  return out;
}

/** The five sections echoed under 1.0's names (systems and notes were folded into exam/history on save). */
function legacyMirror(fields: Record<SectionKey, string>): Record<LegacyKey, string> {
  return {
    chiefComplaints: fields.history, diagnosis: fields.diagnosis, generalExamination: fields.examination,
    clinicalNotes: '', advice: fields.treatmentPlan, cvs: '', rs: '', cns: '', pa: '',
  };
}

/** OPDAssessment row → the note the app edits. */
export function shapeAssessment(a: AssessmentRow) {
  const { diagnosis, treatmentPlan } = splitPlan(a.treatmentPlan);
  const raw: Record<SectionKey, string | null | undefined> = {
    history: a.history, examination: a.examination, diagnosis, investigation: a.investigation, treatmentPlan,
  };
  const fields = {} as Record<SectionKey, string>;
  const drawn: SectionKey[] = [];
  for (const k of SECTION_KEYS) {
    if (isDrawing(raw[k])) { drawn.push(k); fields[k] = ''; }
    else fields[k] = raw[k] ?? '';
  }

  let template: { schema: unknown[]; values: Record<string, unknown> } | null = null;
  if (a.noteTemplateId && a.templatedValues) {
    try {
      const t = JSON.parse(a.templatedValues) as { _schema?: unknown[]; _values?: Record<string, unknown> };
      template = { schema: Array.isArray(t._schema) ? t._schema : [], values: t._values ?? {} };
    } catch {
      template = { schema: [], values: {} };
    }
  }

  return {
    id: a.id,
    // 1.0.1+ reads the five sections; 1.0.0 reads its old names (see LEGACY_FIELD_KEYS).
    fields: { ...legacyMirror(fields), ...fields },
    /** Sections drawn by hand on the web — kept as they are when the app saves. */
    drawn,
    vitals: Object.fromEntries(VITAL_KEYS.map((k) => [k, a[k] ?? ''])) as Record<VitalKey, string>,
    extras: {
      dietType: a.oralDiet ?? '',
      enteralFeed: a.enteralFeed ?? '',
      npo: !!a.npo,
      allergies: a.allergies ?? '',
      painScore: a.painScore ?? '',
      otherScreening: !!a.screeningReq,
      counsellingImplants: !!a.implantCounsel,
    } satisfies AssessmentExtras,
    followUp: a.followUp ?? '',
    vaccinations: parseVaccinationList(a.vaccinations),
    noteTemplateId: a.noteTemplateId ?? null,
    template,
    updatedAt: a.updatedAt ?? a.createdAt ?? null,
  };
}

/** The old DoctorNote (notes saved by earlier app versions): shown read-only. */
export function legacyNoteSections(n: Record<string, unknown>): { label: string; value: string }[] {
  const labels: [string, string][] = [
    ['chiefComplaints', 'Chief complaints'], ['generalExamination', 'General examination'],
    ['cvs', 'CVS'], ['rs', 'RS'], ['cns', 'CNS'], ['pa', 'P/A'],
    ['diagnosis', 'Diagnosis'], ['clinicalNotes', 'Clinical notes'], ['advice', 'Advice'],
  ];
  return labels
    .map(([k, label]) => ({ label, value: typeof n[k] === 'string' ? (n[k] as string).trim() : '' }))
    .filter((s) => s.value && !s.value.startsWith('data:'));
}

export type AppNoteBody = {
  fields?: Partial<Record<SectionKey, unknown>>;
  vitals?: Partial<Record<VitalKey, unknown>>;
  extras?: Partial<Record<keyof AssessmentExtras, unknown>>;
  followUp?: unknown;
  vaccinations?: unknown;
  noteTemplateId?: unknown;
  templatedValueMap?: unknown;
};

export type NoteContext = {
  /** True when the visit has no OPDAssessment yet. */
  creating: boolean;
  appt: { patientName: string; age: string | null; gender: string | null; prnNumber: number; date: string; department: string | null };
  doctor: { name: string | null; kmcNo: string | null; department: string | null };
  /** "HH:mm" (IST) — the assessment time on a new note. */
  nowTime: string;
  /** Sections drawn on the web: never overwritten from the phone. */
  drawn?: SectionKey[];
};

const str = (v: unknown, max = 20000): string | undefined => (typeof v === 'string' ? v.slice(0, max) : undefined);
const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);

/**
 * App body → the web OPD form's field names (input of mapOpdFormToColumns).
 * Only what the app sent is included, so an update never blanks a column the
 * app doesn't show. A new note also gets the patient/doctor header the web form fills.
 */
export function appBodyToForm(body: AppNoteBody, ctx: NoteContext): Record<string, unknown> {
  const form: Record<string, unknown> = {};
  const drawn = new Set(ctx.drawn ?? []);
  const sections = legacyFieldsToSections(body.fields as Record<string, unknown> | undefined) ?? body.fields;

  for (const k of SECTION_KEYS) {
    const v = str(sections?.[k]);
    if (v === undefined || drawn.has(k)) continue;
    form[k] = v;
  }
  // diagnosis and treatmentPlan share one column: send both so neither is lost.
  if (drawn.has('treatmentPlan')) { delete form.diagnosis; delete form.treatmentPlan; }

  for (const k of VITAL_KEYS) {
    const v = str(body.vitals?.[k], 40);
    if (v !== undefined) form[k] = v.trim();
  }

  const e = body.extras ?? {};
  const set = (formKey: string, v: unknown) => { if (v !== undefined) form[formKey] = v; };
  set('dietType', str(e.dietType, 100));
  set('enteralFeed', str(e.enteralFeed, 200));
  set('npo', bool(e.npo));
  set('allergies', str(e.allergies, 2000));
  const pain = str(e.painScore, 10);
  if (pain !== undefined) form.painScore = PAIN_SCORES.includes(pain) ? pain : '';
  set('otherScreening', bool(e.otherScreening));
  set('counsellingImplants', bool(e.counsellingImplants));

  if (body.followUp !== undefined) form.followUp = body.followUp;
  if (body.vaccinations !== undefined) {
    // Signature column = the note's doctor where not already signed (as the web does).
    form.vaccinations = Array.isArray(body.vaccinations)
      ? body.vaccinations.map((v) => (v && typeof v === 'object' ? { ...(v as object), signedBy: (v as any).signedBy || ctx.doctor.name } : v))
      : body.vaccinations;
  }

  if (ctx.creating) {
    form.patientName = ctx.appt.patientName;
    form.age = ctx.appt.age ?? undefined;
    form.gender = ctx.appt.gender ?? undefined;
    form.uhid = String(ctx.appt.prnNumber);
    form.date = ctx.appt.date;
    form.consultant = ctx.doctor.name ?? undefined;
    form.department = ctx.doctor.department ?? ctx.appt.department ?? undefined;
    form.assessmentTime = ctx.nowTime;
    form.doctorName = ctx.doctor.name ?? undefined;
    form.kmcNo = ctx.doctor.kmcNo ?? undefined;
  }
  return form;
}

/** Template part of the save: a chosen template, or cleared back to the standard sections. */
export function templateChoice(body: AppNoteBody): { noteTemplateId: string; values: Record<string, unknown> } | null {
  if (typeof body.noteTemplateId === 'string' && body.noteTemplateId && body.templatedValueMap && typeof body.templatedValueMap === 'object') {
    return { noteTemplateId: body.noteTemplateId, values: body.templatedValueMap as Record<string, unknown> };
  }
  return null;
}

type FollowUpAppt = { patientType: string | null; type: string | null; isfollowup: boolean | null };

/**
 * Follow-up flag + the "free follow-up within 7 working days" WhatsApp, the
 * same rule as the web's Today's consultations (followUp()):
 *  - Start consultation: a New patient on a visit that isn't a follow-up and
 *    isn't marked yet → mark + send.
 *  - Saving a follow-up on the note: mark any visit that isn't a follow-up and
 *    isn't marked yet; send only for a New patient.
 * Old patients and follow-up visits are never sent the message.
 */
export function followUpOnStart(a: FollowUpAppt): { mark: boolean; send: boolean } {
  const mark = a.patientType === 'New' && a.type !== 'followUp' && !a.isfollowup;
  return { mark, send: mark };
}

export function followUpOnNoteSave(a: FollowUpAppt, noteFollowUp: string | null | undefined): { mark: boolean; send: boolean } {
  const mark = !!noteFollowUp?.trim() && !a.isfollowup && a.type !== 'followUp';
  return { mark, send: mark && a.patientType === 'New' };
}

/** True when the note says something clinical (sections, a filled template, vaccines or a follow-up). */
export function hasClinicalContent(form: Record<string, unknown>, template: { values: Record<string, unknown> } | null): boolean {
  const text = SECTION_KEYS.some((k) => typeof form[k] === 'string' && (form[k] as string).trim());
  const tpl = !!template && Object.values(template.values).some((v) =>
    Array.isArray(v) ? v.length : v && typeof v === 'object' ? Object.keys(v).length : v !== '' && v !== false && v != null);
  return text || tpl;
}
