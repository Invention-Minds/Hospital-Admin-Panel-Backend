import { openai } from '../config/openai';

// Phase 9.21 — OPD assessment AI auto-fill.
//
// Structures a doctor's free-text/voice dictation into the field keys of the
// doctor's chosen OPD note template. Same model + JSON-object response as the
// existing OPD voice flow (voiceOPD.controller). Strictly extractive: it only
// uses what the doctor actually said and never invents clinical findings.

export interface OpdFieldDef {
  key: string;
  label: string;
  type: string;
  options?: string[];
  required?: boolean;
  helpText?: string;
  /** For type 'table': row and column headings (e.g. ENT ear: EAC/TM × R/L). */
  rows?: string[];
  columns?: string[];
}

/**
 * Keep only the table cells the template defines, as { row: { column: text } }.
 * Anything else the model returns for a table (a sentence, unknown rows) is dropped.
 */
export function sanitizeTableValue(value: unknown, field: OpdFieldDef): Record<string, Record<string, string>> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out: Record<string, Record<string, string>> = {};
  const src = value as Record<string, unknown>;
  for (const row of field.rows ?? []) {
    const cells = src[row];
    if (!cells || typeof cells !== 'object' || Array.isArray(cells)) continue;
    for (const col of field.columns ?? []) {
      const v = (cells as Record<string, unknown>)[col];
      if (typeof v === 'string' && v.trim()) (out[row] ??= {})[col] = v.trim();
    }
  }
  return Object.keys(out).length ? out : null;
}

export interface OpdAiDraft {
  templatedValueMap: Record<string, unknown>;
  modelVersion: string;
  generatedAt: string;
}

// The same model the OPD voice transcription/structuring uses.
const MODEL = 'gpt-4o-mini';

export async function generateTemplatedOpdDraft(
  dictation: string,
  template: { name: string; fields: OpdFieldDef[] },
  header?: { name?: string | null; age?: string | null; gender?: string | null; vitals?: string | null },
): Promise<OpdAiDraft> {
  // Hand-written canvas fields can't be filled by the model — skip them.
  const fields = (template.fields ?? []).filter((f) => f.type !== 'handwritten');

  const fieldGuide = fields
    .map((f) => {
      const opts = f.options?.length ? ` (options: ${f.options.join(' | ')})` : '';
      const help = f.helpText ? ` — ${f.helpText}` : '';
      if (f.type === 'table') {
        const rows = (f.rows ?? []).map((r) => JSON.stringify(r)).join(', ');
        const cols = (f.columns ?? []).map((c) => JSON.stringify(c)).join(', ');
        return `  • ${f.key} (table): ${f.label}${help} — return an object { "<row>": { "<column>": "text" } } using exactly these rows: ${rows}; columns: ${cols}. Put each finding in its own cell (e.g. right side → the R column). Omit cells not mentioned.`;
      }
      return `  • ${f.key} (${f.type})${opts}: ${f.label}${help}`;
    })
    .join('\n');

  const system = [
    "You are a medical scribe structuring an Indian OPD doctor's dictation into a department template.",
    'Return ONLY a JSON object keyed by EXACTLY these template field keys — no extra keys, no nesting.',
    'Use ONLY information explicitly stated in the dictation. If a field is not mentioned, return an empty string "".',
    'Never invent clinical findings, diagnoses, vitals, or medications.',
    'For select/radio fields, choose only from the listed options (or "" if none fit).',
    'For multiselect fields, return a comma-separated string of the chosen options.',
    'Plain text values only — do not nest objects or arrays, EXCEPT table fields, which use the row/column object described for them.',
    '',
    `Template "${template.name}" fields:`,
    fieldGuide,
  ].join('\n');

  const userContent = [
    header
      ? `Patient: ${[header.name, header.age ? header.age + 'y' : '', header.gender].filter(Boolean).join(', ')}`
      : '',
    header?.vitals ? `Vitals: ${header.vitals}` : '',
    '',
    'Doctor dictation:',
    dictation,
  ].filter(Boolean).join('\n');

  const completion = await openai.chat.completions.create({
    model: MODEL,
    temperature: 0.2,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: userContent },
    ],
    response_format: { type: 'json_object' },
  });

  const raw = completion.choices[0]?.message?.content ?? '{}';
  let parsed: Record<string, unknown> = {};
  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj === 'object') parsed = obj as Record<string, unknown>;
  } catch {
    parsed = {};
  }

  // Drop any keys the model invented that aren't in the template.
  // Tables are kept only as clean { row: { column: text } } cells.
  const byKey = new Map(fields.map((f) => [f.key, f] as const));
  const templatedValueMap: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed)) {
    const field = byKey.get(k);
    if (!field) continue;
    if (field.type === 'table') {
      const table = sanitizeTableValue(v, field);
      if (table) templatedValueMap[k] = table;
      continue;
    }
    templatedValueMap[k] = v;
  }

  return { templatedValueMap, modelVersion: MODEL, generatedAt: new Date().toISOString() };
}
