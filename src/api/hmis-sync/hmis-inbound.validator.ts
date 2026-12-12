import {
  COMMON_FIELDS,
  EVENT_SPECS,
  FieldRule,
  FieldType,
  M,
} from './hmis-inbound.spec';

/**
 * Pure validation of one HMIS inbound event against the OPD Phase 1 rules in
 * hmis-inbound.spec.ts. No DB access — the controller decides what to store.
 */

export interface InboundEventMeta {
  eventId: string | null;
  eventType: string | null;
  eventTime: Date | null;
  sequenceNo: bigint | null;
  recordType: string | null;
  recordKey: string | null;
  prn: string | null;
  visitNo: string | null;
}

export interface InboundValidation {
  errors: string[];
  warnings: string[];
  meta: InboundEventMeta;
}

type Obj = Record<string, unknown>;

const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DECIMAL_TEXT_RE = /^-?\d+(\.\d{1,2})?$/;

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

const getPath = (o: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((acc, k) => (isObj(acc) ? acc[k] : undefined), o);

/** Resolve a rule path (which may contain `[]`) into labelled values. */
const expand = (o: unknown, path: string, prefix = ''): { label: string; value: unknown }[] => {
  const i = path.indexOf('[].');
  if (i === -1) return [{ label: prefix + path, value: getPath(o, path) }];
  const arrPath = path.slice(0, i);
  const rest = path.slice(i + 3);
  const arr = getPath(o, arrPath);
  if (!Array.isArray(arr)) return []; // the array's own rule reports this
  return arr.flatMap((el, idx) => expand(el, rest, `${prefix}${arrPath}[${idx}].`));
};

const describe = (type: FieldType): string => {
  if (Array.isArray(type)) return `one of ${type.join(', ')}`;
  switch (type) {
    case 'string': return 'non-empty text';
    case 'stringOrEmpty': return 'text';
    case 'stringOrNull': return 'text or null';
    case 'int': return 'a whole number';
    case 'bool': return 'true or false';
    case 'datetime': return 'an ISO 8601 date-time with time zone offset, e.g. 2026-12-07T10:30:00+05:30';
    case 'date': return 'a date as YYYY-MM-DD';
    case 'decimal': return 'an amount with at most 2 decimal places';
    case 'digits10': return '10 digits as text';
    case 'digits6': return '6 digits as text';
    case 'array': return 'a list';
    case 'array1': return 'a list with at least one entry';
    default: return String(type);
  }
};

const validDate = (s: string): boolean => {
  const [y, m, d] = s.slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};

const typeOk = (type: FieldType, v: unknown): boolean => {
  if (Array.isArray(type)) return typeof v === 'string' && type.includes(v);
  switch (type) {
    case 'string': return typeof v === 'string' && v.trim() !== '';
    case 'stringOrEmpty': return typeof v === 'string';
    case 'stringOrNull': return v === null || typeof v === 'string';
    case 'int': return typeof v === 'number' && Number.isSafeInteger(v);
    case 'bool': return typeof v === 'boolean';
    case 'datetime':
      return typeof v === 'string' && DATETIME_RE.test(v) && validDate(v) && !Number.isNaN(Date.parse(v));
    case 'date': return typeof v === 'string' && DATE_RE.test(v) && validDate(v);
    case 'decimal':
      if (typeof v === 'number') return Number.isFinite(v) && Math.abs(Math.round(v * 100) - v * 100) < 1e-6;
      return typeof v === 'string' && DECIMAL_TEXT_RE.test(v);
    case 'digits10': return typeof v === 'string' && /^\d{10}$/.test(v);
    case 'digits6': return typeof v === 'string' && /^\d{6}$/.test(v);
    case 'array': return Array.isArray(v);
    case 'array1': return Array.isArray(v) && v.length > 0;
    default: return false;
  }
};

const isMissing = (rule: FieldRule, v: unknown): boolean =>
  v === undefined || (v === null && rule.type !== 'stringOrNull');

const applyRule = (payload: Obj, rule: FieldRule, out: Set<string>): void => {
  for (const { label, value } of expand(payload, rule.path)) {
    if (isMissing(rule, value)) {
      if (rule.required) out.add(`${label} is required`);
      continue;
    }
    if (!typeOk(rule.type, value)) out.add(`${label} must be ${describe(rule.type)}`);
  }
};

const textOrNull = (v: unknown, max: number): string | null =>
  typeof v === 'string' && v.trim() !== '' && v.trim().length <= max ? v.trim() : null;

export const validateHmisEvent = (payload: Obj): InboundValidation => {
  const errors = new Set<string>();
  const warnings = new Set<string>();

  for (const rule of COMMON_FIELDS) applyRule(payload, rule, errors);

  const eventType = typeof payload.eventType === 'string' ? payload.eventType : null;
  const spec = eventType ? EVENT_SPECS[eventType] : undefined;
  if (eventType && !spec) errors.add(`Unknown eventType "${eventType}"`);

  if (typeof payload.eventId === 'string' && payload.eventId.trim().length > 191) {
    errors.add('eventId must be at most 191 characters');
  }

  let recordKey: string | null = null;
  if (spec) {
    if (spec.patientScoped) applyRule(payload, M('prn', 'string'), errors);
    if (spec.visitScoped) applyRule(payload, M('visitNo', 'string'), errors);
    for (const rule of spec.fields) applyRule(payload, rule, errors);

    const cond = spec.conditional ? spec.conditional(payload) : {};
    for (const rule of cond.required ?? []) applyRule(payload, rule, errors);
    for (const msg of cond.errors ?? []) errors.add(msg);
    for (const rule of cond.warn ?? []) {
      const before = new Set<string>();
      applyRule(payload, rule, before);
      before.forEach((m) => warnings.add(m));
    }

    const key = spec.recordKey(payload);
    recordKey = typeof key === 'string' && key.length <= 191 ? key : null;
  }

  const eventTime =
    typeof payload.eventTime === 'string' && typeOk('datetime', payload.eventTime)
      ? new Date(payload.eventTime)
      : null;
  const sequenceNo =
    typeof payload.sequenceNo === 'number' && Number.isSafeInteger(payload.sequenceNo)
      ? BigInt(payload.sequenceNo)
      : null;

  return {
    errors: [...errors],
    warnings: [...warnings],
    meta: {
      eventId: textOrNull(payload.eventId, 191),
      eventType: textOrNull(payload.eventType, 64),
      eventTime,
      sequenceNo,
      recordType: spec ? spec.recordType : null,
      recordKey,
      prn: textOrNull(payload.prn, 64),
      visitNo: textOrNull(payload.visitNo, 64),
    },
  };
};
