import { openai } from '../config/openai';
import prisma from './prisma-client';
import { splitPlan } from '../api/opd/opd-diagnosis';
import { syncAllDoctors } from './research-case-sync';

/**
 * Research case studies — de-identified timeline + AI draft.
 *
 * The timeline is rebuilt from the linked encounters on every read (nothing
 * clinical is copied into ResearchCase), and is de-identified: dates become
 * "Day N" from the first encounter, and the patient's name, PRN and phone-like
 * numbers are scrubbed from free text. The same timeline is what the model
 * sees, so no identifiers are sent to the AI provider.
 */

const MODEL = process.env.CASE_STUDY_AI_MODEL || process.env.DISCHARGE_AI_MODEL || 'gpt-4o-mini';
const DAY_MS = 24 * 60 * 60 * 1000;
const PROMPT_BUDGET = 24000;

export const SECTION_KEYS = [
  'presentation', 'history', 'examination', 'investigations', 'diagnosis',
  'treatment', 'progress', 'outcome', 'followUp', 'discussion', 'learningPoints',
] as const;
export type SectionKey = typeof SECTION_KEYS[number];

export const OUTCOMES = ['IMPROVED', 'SAME', 'WORSE', 'LOST_TO_FOLLOWUP', 'DISCHARGED', 'EXPIRED', 'UNKNOWN'] as const;

export interface TimelineEntry {
  day: number;
  type: 'OPD' | 'IPD_ADMISSION' | 'IPD_NOTE' | 'DISCHARGE';
  title: string;
  items: { label: string; value: string }[];
}

const clip = (s: string, n = 1500) => (s.length > n ? `${s.slice(0, n)}…` : s);
const isDrawing = (s: unknown) => typeof s === 'string' && s.startsWith('data:');
const stripHtml = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

function makeScrubber(names: string[], ids: string[]) {
  const nameParts = Array.from(new Set(
    names.flatMap((n) => (n ?? '').split(/\s+/)).map((p) => p.replace(/[^\p{L}]/gu, '')).filter((p) => p.length >= 3),
  ));
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const nameRe = nameParts.length ? new RegExp(`\\b(${nameParts.map(esc).join('|')})\\b`, 'gi') : null;
  const idRe = ids.filter(Boolean).length ? new RegExp(`\\b(${ids.filter(Boolean).map(esc).join('|')})\\b`, 'g') : null;
  return (text: string): string => {
    let t = stripHtml(text);
    if (nameRe) t = t.replace(nameRe, '[patient]');
    if (idRe) t = t.replace(idRe, '[id]');
    t = t.replace(/(\+?91[\s-]?)?\b[6-9]\d{9}\b/g, '[phone]');
    t = t.replace(/\b\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b/g, '[date]');
    t = t.replace(/\b\d{4}-\d{2}-\d{2}\b/g, '[date]');
    return t;
  };
}

function push(items: TimelineEntry['items'], label: string, value: unknown, scrub: (s: string) => string) {
  if (value == null || isDrawing(value)) return;
  const s = typeof value === 'string' ? value : String(value);
  const v = scrub(s);
  if (v) items.push({ label, value: clip(v) });
}

/** Templated OPD note: { _schema: [{ key, label, type }], _values: { key: value } }. */
function templatedItems(raw: string | null, scrub: (s: string) => string): TimelineEntry['items'] {
  if (!raw) return [];
  try {
    const t = JSON.parse(raw) as { _schema?: { key?: string; label?: string; type?: string }[]; _values?: Record<string, unknown> };
    const vals = t._values ?? {};
    const labels = new Map((t._schema ?? []).map((f) => [f.key, f.label || f.key]));
    const out: TimelineEntry['items'] = [];
    for (const [k, v] of Object.entries(vals)) {
      if (v == null || v === '' || isDrawing(v)) continue;
      const text = Array.isArray(v) ? v.join(', ') : typeof v === 'object' ? JSON.stringify(v) : String(v);
      push(out, String(labels.get(k) ?? k), text, scrub);
    }
    return out;
  } catch {
    return [];
  }
}

export async function buildCaseTimeline(caseId: string): Promise<{ timeline: TimelineEntry[]; startedAt: Date | null }> {
  const c = await prisma.researchCase.findUnique({
    where: { id: caseId },
    select: { patientKey: true, encounters: { orderBy: { occurredAt: 'asc' }, select: { sourceType: true, sourceId: true, occurredAt: true } } },
  });
  if (!c) throw Object.assign(new Error('Case not found'), { status: 404 });
  if (!c.encounters.length) return { timeline: [], startedAt: null };

  const opdIds = c.encounters.filter((e) => e.sourceType === 'OPD').map((e) => Number(e.sourceId)).filter(Number.isFinite);
  const ipdIds = c.encounters.filter((e) => e.sourceType === 'IPD').map((e) => e.sourceId);

  const [opd, ipd] = await Promise.all([
    opdIds.length
      ? prisma.oPDAssessment.findMany({
          where: { id: { in: opdIds } },
          select: {
            id: true, createdAt: true, name: true, uhId: true, history: true, examination: true, investigation: true,
            treatmentPlan: true, followUp: true, allergies: true, bp: true, pulse: true, hr: true, rr: true, temp: true, spo2: true,
            weight: true, painScore: true, noteTemplateId: true, templatedValues: true,
          },
        })
      : [],
    ipdIds.length
      ? prisma.ipdAdmission.findMany({
          where: { id: { in: ipdIds } },
          select: {
            id: true, admissionDate: true, admissionType: true, diagnosis: true, roomType: true,
            diagnosisCodes: { select: { category: true, code: true, description: true } },
            progressNotes: { orderBy: { date: 'asc' }, take: 40, select: { date: true, subjective: true, objective: true, assessment: true, plan: true } },
            discharge: {
              select: {
                dischargeDate: true, dischargeType: true, finalDiagnosis: true, proceduresDone: true, conditionAtDischarge: true,
                dischargeSummary: true, followUpDate: true, medications: true, advice: true,
              },
            },
          },
        })
      : [],
  ]);

  const prn = Number(c.patientKey);
  const patient = Number.isInteger(prn) ? await prisma.patient.findUnique({ where: { prn }, select: { name: true, phoneNumber: true } }) : null;
  const scrub = makeScrubber(
    [patient?.name ?? '', ...opd.map((o) => o.name ?? '')],
    [c.patientKey, ...opd.map((o) => o.uhId ?? ''), patient?.phoneNumber ?? ''],
  );

  const t0 = c.encounters[0].occurredAt.getTime();
  const dayOf = (d: Date) => Math.max(0, Math.floor((d.getTime() - t0) / DAY_MS));
  const entries: (TimelineEntry & { at: number })[] = [];

  for (const o of opd) {
    const items: TimelineEntry['items'] = [];
    const vitals = [['BP', o.bp], ['Pulse', o.pulse ?? o.hr], ['RR', o.rr], ['Temp', o.temp], ['SpO2', o.spo2], ['Wt', o.weight], ['Pain', o.painScore]]
      .filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(', ');
    if (vitals) items.push({ label: 'Vitals', value: vitals });
    const { diagnosis, treatmentPlan } = splitPlan(isDrawing(o.treatmentPlan) ? '' : o.treatmentPlan);
    push(items, 'Diagnosis', diagnosis, scrub);
    push(items, 'History', o.history, scrub);
    push(items, 'Examination', o.examination, scrub);
    push(items, 'Investigations', o.investigation, scrub);
    push(items, 'Treatment plan', treatmentPlan, scrub);
    push(items, 'Allergies', o.allergies, scrub);
    if (o.noteTemplateId) items.push(...templatedItems(o.templatedValues, scrub));
    push(items, 'Follow-up advised', o.followUp, scrub);
    const drawn = [o.history, o.examination, o.investigation, o.treatmentPlan].some(isDrawing);
    if (drawn) items.push({ label: 'Note', value: 'Some sections were handwritten and are not included.' });
    entries.push({ at: o.createdAt.getTime(), day: dayOf(o.createdAt), type: 'OPD', title: 'OPD visit', items });
  }

  for (const a of ipd) {
    const items: TimelineEntry['items'] = [];
    push(items, 'Admission type', a.admissionType, scrub);
    push(items, 'Room', a.roomType, scrub);
    push(items, 'Diagnosis', a.diagnosis, scrub);
    const codes = a.diagnosisCodes.filter((d) => d.category.startsWith('icd')).map((d) => `${d.code} ${d.description}`).join('; ');
    if (codes) items.push({ label: 'ICD (admission)', value: codes });
    entries.push({ at: a.admissionDate.getTime(), day: dayOf(a.admissionDate), type: 'IPD_ADMISSION', title: 'Admitted', items });

    for (const n of a.progressNotes) {
      const ni: TimelineEntry['items'] = [];
      push(ni, 'S', n.subjective, scrub);
      push(ni, 'O', n.objective, scrub);
      push(ni, 'A', n.assessment, scrub);
      push(ni, 'P', n.plan, scrub);
      if (ni.length) entries.push({ at: n.date.getTime(), day: dayOf(n.date), type: 'IPD_NOTE', title: 'Progress note', items: ni });
    }

    const d = a.discharge;
    if (d) {
      const di: TimelineEntry['items'] = [];
      push(di, 'Discharge type', d.dischargeType, scrub);
      push(di, 'Final diagnosis', d.finalDiagnosis, scrub);
      push(di, 'Procedures', d.proceduresDone, scrub);
      push(di, 'Condition at discharge', d.conditionAtDischarge, scrub);
      push(di, 'Summary', d.dischargeSummary, scrub);
      try {
        const meds = JSON.parse(d.medications || '[]');
        if (Array.isArray(meds) && meds.length) {
          di.push({ label: 'Discharge medicines', value: clip(meds.map((m: any) => [m.name ?? m.drugName ?? m.drug, m.dose ?? m.dosage, m.frequency, m.duration].filter(Boolean).join(' ')).join('; ')) });
        }
      } catch { /* medications column may hold free text */ push(di, 'Discharge medicines', d.medications, scrub); }
      push(di, 'Advice', d.advice, scrub);
      if (d.followUpDate) di.push({ label: 'Follow-up', value: `Day ${dayOf(d.followUpDate)}` });
      entries.push({ at: d.dischargeDate.getTime(), day: dayOf(d.dischargeDate), type: 'DISCHARGE', title: 'Discharged', items: di });
    }
  }

  entries.sort((x, y) => x.at - y.at);
  return { timeline: entries.map(({ at: _at, ...e }) => e), startedAt: c.encounters[0].occurredAt };
}

function timelineText(tl: TimelineEntry[]): string {
  const parts: string[] = [];
  let used = 0;
  for (const e of tl) {
    const block = [`### Day ${e.day} — ${e.title}`, ...e.items.map((i) => `${i.label}: ${i.value}`)].join('\n');
    if (used + block.length > PROMPT_BUDGET) { parts.push('…(later entries omitted for length)'); break; }
    parts.push(block);
    used += block.length;
  }
  return parts.join('\n\n');
}

/** Codes the model named, kept only when they exist in the hospital ICD master, plus term matches. */
async function resolveIcd(codes: string[], terms: string[]): Promise<{ code: string; description: string; match: 'code' | 'term' }[]> {
  const out = new Map<string, { code: string; description: string; match: 'code' | 'term' }>();
  const clean = codes.map((c) => String(c).trim().toUpperCase()).filter((c) => /^[A-Z]\d{2}(\.\w{1,4})?$/.test(c)).slice(0, 10);
  if (clean.length) {
    const rows = await prisma.diagnosisCodeMaster.findMany({ where: { category: 'icd', isActive: true, code: { in: clean } }, select: { code: true, description: true } });
    for (const r of rows) out.set(r.code, { ...r, match: 'code' });
    // A specific code the master lacks: fall back to its 3-character category.
    const missing = clean.filter((c) => !out.has(c) && c.includes('.')).map((c) => c.split('.')[0]);
    if (missing.length) {
      const parents = await prisma.diagnosisCodeMaster.findMany({ where: { category: 'icd', isActive: true, code: { in: missing } }, select: { code: true, description: true } });
      for (const r of parents) out.set(r.code, { ...r, match: 'code' });
    }
  }
  for (const term of terms.map((t) => String(t).trim()).filter((t) => t.length >= 3).slice(0, 5)) {
    const rows = await prisma.diagnosisCodeMaster.findMany({
      where: { category: 'icd', isActive: true, description: { contains: term } },
      select: { code: true, description: true },
      take: 3,
    });
    for (const r of rows) if (!out.has(r.code)) out.set(r.code, { ...r, match: 'term' });
  }
  return Array.from(out.values()).slice(0, 10);
}

const inFlight = new Set<string>();

/**
 * Lost-to-follow-up / expired are facts from the record, and an outcome the
 * doctor already set is theirs; otherwise the model judges it from the course
 * (e.g. DISCHARGED becomes IMPROVED once a follow-up visit shows recovery).
 */
function keepOutcome(c: { outcome: string | null; updatedById: number | null }, overwrite?: boolean): boolean {
  if (!c.outcome) return false;
  if (c.outcome === 'LOST_TO_FOLLOWUP' || c.outcome === 'EXPIRED') return true;
  return !overwrite && c.updatedById != null;
}

/**
 * Draft the case study write-up + ICD suggestions. Stores the result on the
 * case; never overwrites sections the doctor already edited (FINAL cases are
 * never redrafted).
 */
export async function draftResearchCase(caseId: string, opts: { overwrite?: boolean } = {}): Promise<void> {
  if (inFlight.has(caseId)) return;
  inFlight.add(caseId);
  try {
    const c = await prisma.researchCase.findUnique({
      where: { id: caseId },
      select: { status: true, sections: true, outcome: true, closeReason: true, ageBand: true, gender: true, department: true, diagnosisText: true, title: true, updatedById: true },
    });
    if (!c || c.status === 'FINAL') return;

    const { timeline } = await buildCaseTimeline(caseId);
    if (!timeline.length) return;

    const system = [
      'You write clinical case studies for doctors\' research, from a de-identified patient timeline (Indian hospital).',
      'Use ONLY facts present in the timeline. Never invent findings, test results, drugs, doses or outcomes.',
      'If something is not documented, say "Not documented" for that section rather than guessing.',
      'Write in concise clinical English suitable for a case report. Do not include any names or identifiers.',
      'Return ONLY a JSON object with keys:',
      '  title: short case title (e.g. "Community-acquired pneumonia in a 60-69 year old managed as outpatient")',
      `  sections: object with string keys ${SECTION_KEYS.join(', ')}`,
      '    presentation = chief complaints at first visit; history = relevant history; examination = key findings;',
      '    investigations = tests and results; diagnosis = final/working diagnosis; treatment = management given;',
      '    progress = course across visits/admission with day numbers; outcome = status at last contact;',
      '    followUp = follow-up adherence; discussion = brief clinical discussion of the case;',
      '    learningPoints = 2-4 bullet points, each starting with "- ".',
      `  outcome: one of ${OUTCOMES.join(' | ')} — judged from the documented course`,
      '  icdCodes: array of up to 4 ICD-10 codes (e.g. "J18.9") that best fit the documented diagnosis',
      '  icdTerms: array of up to 3 short diagnosis terms for searching an ICD list (e.g. "pneumonia")',
    ].join('\n');

    const header = [
      `Patient: age band ${c.ageBand ?? 'unknown'}, gender ${c.gender ?? 'unknown'}, department ${c.department ?? 'unknown'}`,
      c.closeReason === 'FOLLOWUP_MISSED' ? 'Note: the patient did not return for the advised follow-up (lost to follow-up).' : '',
      c.closeReason === 'MANUAL' ? 'Note: the case was closed by the doctor; the course may be incomplete.' : '',
    ].filter(Boolean).join('\n');

    let parsed: any = {};
    try {
      const completion = await openai.chat.completions.create({
        model: MODEL,
        temperature: 0.2,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: `${header}\n\nTimeline:\n${timelineText(timeline)}` },
        ],
        response_format: { type: 'json_object' },
      });
      parsed = JSON.parse(completion.choices[0]?.message?.content ?? '{}');
    } catch (e) {
      await prisma.researchCase.update({ where: { id: caseId }, data: { aiStatus: 'FAILED', aiError: (e as Error).message.slice(0, 1000) } });
      return;
    }

    const aiSections: Record<string, string> = {};
    for (const k of SECTION_KEYS) {
      const v = parsed?.sections?.[k];
      aiSections[k] = typeof v === 'string' ? v : Array.isArray(v) ? v.map((x) => `- ${x}`).join('\n') : '';
    }
    let existing: Record<string, string> = {};
    try { existing = c.sections ? JSON.parse(c.sections) : {}; } catch { existing = {}; }
    const sections = opts.overwrite ? aiSections : { ...aiSections, ...Object.fromEntries(Object.entries(existing).filter(([, v]) => typeof v === 'string' && v.trim())) };

    const icd = await resolveIcd(Array.isArray(parsed?.icdCodes) ? parsed.icdCodes : [], Array.isArray(parsed?.icdTerms) ? parsed.icdTerms : []);
    const outcome = OUTCOMES.includes(parsed?.outcome) ? parsed.outcome : null;

    await prisma.researchCase.update({
      where: { id: caseId },
      data: {
        sections: JSON.stringify(sections),
        title: opts.overwrite || !c.title ? (typeof parsed?.title === 'string' ? parsed.title.slice(0, 300) : c.title) : c.title,
        icdSuggestions: JSON.stringify(icd),
        outcome: keepOutcome(c, opts.overwrite) ? c.outcome : (outcome ?? c.outcome ?? 'UNKNOWN'),
        aiStatus: 'DRAFTED', aiDraftedAt: new Date(), aiModel: MODEL, aiError: null,
      },
    });
  } finally {
    inFlight.delete(caseId);
  }
}

export const registerResearchCaseCron = (): void => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const cron = require('node-cron');
  let running = false;
  cron.schedule('30 2 * * *', async () => {
    if (running) return;
    running = true;
    try {
      // Builds/closes cases only. AI drafts are written when a research doctor asks.
      const r = await syncAllDoctors();
      const sum = r.reduce((a, x) => ({ created: a.created + x.created, closed: a.closed + x.closed }), { created: 0, closed: 0 });
      console.log(`[research-case] nightly: ${r.length} doctors, ${sum.created} new, ${sum.closed} closed`);
    } catch (err) {
      console.error('Error in research-case cron:', err);
    } finally {
      running = false;
    }
  }, { timezone: 'Asia/Kolkata' });
  console.log('✅ Research case study cron initialized (daily 02:30 IST)');
};
