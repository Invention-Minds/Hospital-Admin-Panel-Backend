/**
 * HMIS inbound events — OPD Phase 1 validation rules.
 *
 * Source: "DocMinds HMIS Integration — OPD Phase 1 Data Requirements" v1.0
 * (21 Sep 2026). Every M field there is `M(...)` here, every O field `O(...)`,
 * and every C field is enforced in that event's `conditional` function.
 *
 * Payload shape: one flat JSON object — the common fields (eventId, eventType,
 * eventTime, sequenceNo, prn, visitNo, doneBy) side by side with the record's
 * own fields, using the document's dot paths as nesting (address.line1 →
 * { address: { line1 } }, items[].lineId → { items: [{ lineId }] }).
 *
 * Where the document is ambiguous we take the reading that a real HMIS can
 * satisfy, and the API sheet says so:
 *  - prn is required only on patient-scoped events (not on masters, which have
 *    no patient).
 *  - TEST_BILLED / SAMPLE_COLLECTED / TEST_CANCELLED describe one test (order
 *    line) each. REPORT_RELEASED / REPORT_AMENDED describe one report, which
 *    may hold several tests (tests[]) each with several parameters
 *    (tests[].parameters[]) — agreed with the HMIS vendor after v1.0.
 *  - Bill change events (amend / cancel / service-cancel / refund) carry the
 *    amendment block against billNo; the full bill block is optional on them.
 *  - authorisationNo on sponsor visits is a warning, not a rejection.
 */

export type FieldType =
  | 'string' // non-empty text
  | 'stringOrEmpty' // text, may be ''
  | 'stringOrNull' // text or null
  | 'int'
  | 'bool'
  | 'datetime' // ISO 8601 with offset
  | 'date' // YYYY-MM-DD
  | 'decimal' // number, or numeric text with up to 2 decimals
  | 'digits10'
  | 'digits6'
  | 'array' // may be empty
  | 'array1' // at least one entry
  | readonly string[]; // enum

export interface FieldRule {
  path: string;
  type: FieldType;
  required: boolean;
}

export interface ConditionalResult {
  required?: FieldRule[];
  warn?: FieldRule[]; // missing → warning only
  errors?: string[];
}

export interface EventSpec {
  recordType: string;
  recordKey: (p: Record<string, unknown>) => unknown;
  patientScoped: boolean; // prn required
  visitScoped: boolean; // visitNo required
  fields: FieldRule[];
  conditional?: (p: Record<string, unknown>) => ConditionalResult;
}

export const M = (path: string, type: FieldType): FieldRule => ({ path, type, required: true });
export const O = (path: string, type: FieldType): FieldRule => ({ path, type, required: false });

// ─── Enums (document values) ─────────────────────────────────────────────
const YES_NO_ACTIVE = 'bool' as const;
const DEPARTMENT_TYPE = ['CLINICAL', 'NON_CLINICAL'] as const;
const STORE_TYPE = ['RETAIL', 'IP', 'SUB_STORE'] as const;
const BED_STATUS = ['VACANT', 'OCCUPIED', 'BLOCKED', 'CLEANING'] as const;
const SCHEDULE_TYPE = ['HOSPITAL', 'SALES'] as const;
const SPONSOR_TYPE = ['INSURANCE', 'CORPORATE', 'OTHER'] as const;
const ITEM_TYPE = ['DRUG', 'CONSUMABLE', 'IMPLANT', 'OTHER'] as const;
const GENDER = ['M', 'F', 'O'] as const;
const AGE_UNIT = ['YEARS', 'MONTHS', 'DAYS'] as const;
const TITLE = ['Mr', 'Mrs', 'Ms', 'Master', 'Baby', 'Dr'] as const;
const VISIT_TYPE = [
  'FIRST_VISIT', 'FOLLOW_UP_VISIT', 'FREE_VISIT', 'SERVICE_VISIT',
  'DAY_CARE_VISIT', 'PERIODIC_VISIT', 'DIALYSIS_VISIT', 'HEALTH_CHECKUP',
] as const;
const VISIT_STATUS = ['ACTIVE', 'CANCELLED'] as const;
const PAY_CATEGORY = ['SELF', 'SPONSOR'] as const;
const BILL_STATUS = ['BILLED', 'UNBILLED', 'CANCELLED'] as const;
const LINE_STATUS = ['BILLED', 'CANCELLED'] as const;
const PAYMENT_MODE = ['CASH', 'CARD', 'UPI', 'CHEQUE', 'CREDIT'] as const;
const CHANGE_TYPE = ['AMENDED', 'CANCELLED', 'SERVICE_CANCELLED', 'REFUND'] as const;
const CHANGE_SCOPE = ['FULL', 'ITEM'] as const;
const RESULT_STATUS = ['PENDING', 'PARTIAL', 'FINAL', 'AMENDED'] as const;
const ABNORMAL_FLAG = ['N', 'L', 'H', 'LL', 'HH'] as const;
const TEST_BILLING_STATUS = ['UNBILLED', 'BILLED', 'CANCELLED'] as const;

// ─── Helpers ─────────────────────────────────────────────────────────────
const get = (p: Record<string, unknown>, path: string): unknown =>
  path.split('.').reduce<unknown>(
    (o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined),
    p,
  );

const keyOf = (...paths: string[]) => (p: Record<string, unknown>) => {
  const parts = paths.map((x) => get(p, x));
  if (parts.some((v) => typeof v !== 'string' || v === '')) return undefined;
  return parts.join('|');
};

// ─── Common fields (every message) ───────────────────────────────────────
export const COMMON_FIELDS: FieldRule[] = [
  M('eventId', 'string'),
  M('eventType', 'string'),
  M('eventTime', 'datetime'),
  M('sequenceNo', 'int'),
  M('doneBy.userId', 'string'),
  O('doneBy.name', 'string'),
];

// ─── Masters ─────────────────────────────────────────────────────────────
const master = (recordType: string, keyPath: string, fields: FieldRule[], conditional?: EventSpec['conditional']): EventSpec => ({
  recordType,
  recordKey: keyOf(keyPath),
  patientScoped: false,
  visitScoped: false,
  fields,
  conditional,
});

const ENTITY = master('ENTITY', 'entityCode', [
  M('entityCode', 'string'), M('entityName', 'string'), M('isActive', YES_NO_ACTIVE),
]);
const DIVISION = master('DIVISION', 'divisionCode', [
  M('divisionCode', 'string'), M('divisionName', 'string'), M('entityCode', 'string'), M('isActive', YES_NO_ACTIVE),
]);
const DEPARTMENT = master('DEPARTMENT', 'departmentCode', [
  M('departmentCode', 'string'), M('departmentName', 'string'), M('divisionCode', 'string'),
  M('departmentType', DEPARTMENT_TYPE), M('isActive', YES_NO_ACTIVE),
]);
const STORE = master('STORE', 'storeCode', [
  M('storeCode', 'string'), M('storeName', 'string'), M('divisionCode', 'string'),
  M('storeType', STORE_TYPE), M('isActive', YES_NO_ACTIVE),
]);
const DOCTOR = master('DOCTOR', 'doctorCode', [
  M('doctorCode', 'string'), M('doctorName', 'string'), M('departmentCode', 'string'),
  O('specialty', 'string'), O('registrationNo', 'string'), M('isActive', YES_NO_ACTIVE),
]);
const SERVICE = master('SERVICE', 'serviceCode', [
  M('serviceCode', 'string'), M('serviceName', 'string'), M('serviceGroup', 'string'),
  O('departmentCode', 'string'), M('isActive', YES_NO_ACTIVE),
]);
const SERVICE_RENDERING: EventSpec = {
  recordType: 'SERVICE_RENDERING',
  recordKey: (p) => {
    const s = get(p, 'serviceCode');
    const d = get(p, 'renderingDepartmentCode');
    if (typeof s !== 'string' || typeof d !== 'string' || !s || !d) return undefined;
    const doc = get(p, 'renderingDoctorCode');
    return [s, d, typeof doc === 'string' ? doc : ''].join('|');
  },
  patientScoped: false,
  visitScoped: false,
  fields: [
    M('serviceCode', 'string'), M('renderingDepartmentCode', 'string'),
    O('renderingDoctorCode', 'string'), M('isActive', YES_NO_ACTIVE),
  ],
};
const NURSING_STATION = master('NURSING_STATION', 'nursingStationCode', [
  M('nursingStationCode', 'string'), M('nursingStationName', 'string'),
  M('divisionCode', 'string'), M('isActive', YES_NO_ACTIVE),
]);
const BED = master('BED', 'bedCode', [
  M('bedCode', 'string'), M('bedNo', 'string'), M('roomNo', 'string'),
  M('wardCode', 'string'), M('wardName', 'string'),
  M('bedCategoryCode', 'string'), M('bedCategoryName', 'string'),
  M('nursingStationCode', 'string'), M('bedStatus', BED_STATUS), M('isActive', YES_NO_ACTIVE),
]);
const SCHEDULE = master('SCHEDULE', 'scheduleId', [
  M('scheduleId', 'string'), M('shortDescription', 'string'), M('description', 'string'),
  M('scheduleType', SCHEDULE_TYPE), M('divisionCode', 'string'),
  M('fromDate', 'date'), M('toDate', 'date'),
]);
const SPONSOR = master('SPONSOR', 'shortName', [
  M('shortName', 'string'), M('sponsorName', 'string'),
  M('sponsorType', SPONSOR_TYPE), M('isActive', YES_NO_ACTIVE),
]);
const ITEM = master(
  'ITEM',
  'itemCode',
  [
    M('itemCode', 'string'), M('itemName', 'string'), M('itemType', ITEM_TYPE),
    O('genericName', 'string'), O('brandName', 'string'), O('form', 'string'), O('strength', 'string'),
    M('uom', 'string'), M('isActive', YES_NO_ACTIVE),
  ],
  (p) =>
    get(p, 'itemType') === 'DRUG'
      ? { required: [M('genericName', 'string'), M('brandName', 'string'), M('form', 'string'), M('strength', 'string')] }
      : {},
);

// ─── Stage 1 — Patient registration ──────────────────────────────────────
const PATIENT_FIELDS: FieldRule[] = [
  M('firstName', 'string'), M('lastName', 'string'),
  O('dateOfBirth', 'date'), O('age.value', 'int'), O('age.unit', AGE_UNIT),
  M('gender', GENDER), M('nationality', 'string'), M('isForeigner', 'bool'), O('passportNo', 'string'),
  M('mobile', 'digits10'), O('alternateMobile', 'digits10'),
  M('bloodGroup', 'string'), O('title', TITLE), M('fullName', 'string'), O('email', 'string'),
  M('address.line1', 'string'), O('address.line2', 'string'), M('address.city', 'string'),
  M('address.district', 'string'), M('address.state', 'string'), M('address.pincode', 'digits6'),
  O('address.country', 'string'),
  M('registeredAt', 'datetime'), M('registeredBy', 'string'),
];

const patientConditional = (p: Record<string, unknown>): ConditionalResult => {
  const required: FieldRule[] = [];
  const errors: string[] = [];
  if (get(p, 'dateOfBirth') === undefined || get(p, 'dateOfBirth') === null) {
    if (get(p, 'age') === undefined || get(p, 'age') === null) {
      errors.push('dateOfBirth or age (age.value + age.unit) is required');
    } else {
      required.push(M('age.value', 'int'), M('age.unit', AGE_UNIT));
    }
  }
  if (get(p, 'isForeigner') === true) required.push(M('passportNo', 'string'));
  return { required, errors };
};

const PATIENT_REGISTERED: EventSpec = {
  recordType: 'PATIENT',
  recordKey: keyOf('prn'),
  patientScoped: true,
  visitScoped: false,
  fields: PATIENT_FIELDS,
  conditional: patientConditional,
};

const PATIENT_UPDATED: EventSpec = {
  ...PATIENT_REGISTERED,
  fields: [
    ...PATIENT_FIELDS,
    M('changedFields', 'array1'),
    M('changedFields[].field', 'string'),
    M('changedFields[].oldValue', 'stringOrNull'),
    M('changedFields[].newValue', 'stringOrNull'),
    M('updatedAt', 'datetime'), M('updatedBy', 'string'),
  ],
};

// ─── Stage 2 + 3 — Visit type and primary doctor ─────────────────────────
// OP_VISIT_CREATED / OP_VISIT_UPDATED carry both stages (same events in the doc).
const VISIT_FIELDS: FieldRule[] = [
  M('visitType', VISIT_TYPE), M('visitDateTime', 'datetime'), M('visitStatus', VISIT_STATUS),
  M('schedule.id', 'string'), M('schedule.shortDescription', 'string'), M('schedule.description', 'string'),
  M('payCategory', PAY_CATEGORY),
  O('sponsor.shortName', 'string'), O('sponsor.name', 'string'), O('sponsor.type', SPONSOR_TYPE),
  O('authorisationNo', 'string'),
  O('followUpOfVisitNo', 'string'), O('followUpValidTill', 'date'),
  O('package.code', 'string'), O('package.name', 'string'),
  O('package.services', 'array'), O('package.services[].code', 'string'), O('package.services[].name', 'string'),
  O('freeVisitReason', 'string'),
  // Stage 3 — primary doctor
  M('department.code', 'string'), M('department.name', 'string'),
  M('doctor.code', 'string'), M('doctor.name', 'string'),
  M('service.code', 'string'), M('service.name', 'string'),
  O('doctor.registrationNo', 'string'), O('unit.code', 'string'),
  O('referringDoctor.code', 'string'), O('referringDoctor.name', 'string'),
];

const visitConditional = (p: Record<string, unknown>): ConditionalResult => {
  const required: FieldRule[] = [];
  const warn: FieldRule[] = [];
  if (get(p, 'payCategory') === 'SPONSOR') {
    required.push(M('sponsor.shortName', 'string'), M('sponsor.name', 'string'), M('sponsor.type', SPONSOR_TYPE));
    warn.push(M('authorisationNo', 'string'));
  }
  switch (get(p, 'visitType')) {
    case 'FOLLOW_UP_VISIT':
      required.push(M('followUpOfVisitNo', 'string'), M('followUpValidTill', 'date'));
      break;
    case 'HEALTH_CHECKUP':
      required.push(
        M('package.code', 'string'), M('package.name', 'string'), M('package.services', 'array1'),
        M('package.services[].code', 'string'), M('package.services[].name', 'string'),
      );
      break;
    case 'FREE_VISIT':
      required.push(M('freeVisitReason', 'string'));
      break;
  }
  if (get(p, 'referringDoctor') !== undefined && get(p, 'referringDoctor') !== null) {
    required.push(M('referringDoctor.code', 'string'), M('referringDoctor.name', 'string'));
  }
  return { required, warn };
};

const OP_VISIT: EventSpec = {
  recordType: 'VISIT',
  recordKey: keyOf('visitNo'),
  patientScoped: true,
  visitScoped: true,
  fields: VISIT_FIELDS,
  conditional: visitConditional,
};

const OP_VISIT_CANCELLED: EventSpec = {
  recordType: 'VISIT',
  recordKey: keyOf('visitNo'),
  patientScoped: true,
  visitScoped: true,
  fields: [
    M('visitStatus', VISIT_STATUS),
    M('cancelledAt', 'datetime'), M('cancelledBy', 'string'), M('cancelReason', 'string'),
  ],
  conditional: (p) =>
    get(p, 'visitStatus') !== undefined && get(p, 'visitStatus') !== 'CANCELLED'
      ? { errors: ['visitStatus must be CANCELLED on OP_VISIT_CANCELLED'] }
      : {},
};

const DOCTOR_CHANGED: EventSpec = {
  recordType: 'VISIT',
  recordKey: keyOf('visitNo'),
  patientScoped: true,
  visitScoped: true,
  fields: [
    M('previousDoctor.code', 'string'), M('newDoctor.code', 'string'),
    M('changedAt', 'datetime'), M('changedBy', 'string'),
    O('department.code', 'string'), O('department.name', 'string'),
    O('doctor.code', 'string'), O('doctor.name', 'string'),
  ],
};

// ─── Stage 4 — Billed status ─────────────────────────────────────────────
const BILL_FIELDS = (required: boolean): FieldRule[] => {
  const R = required ? M : O;
  return [
    R('billStatus', BILL_STATUS), M('billNo', 'string'), O('receiptNo', 'string'),
    R('billDateTime', 'datetime'), O('counterCode', 'string'), R('preparedBy', 'string'),
    R('payCategory', PAY_CATEGORY),
    R('items', 'array1'),
    R('items[].lineId', 'string'), R('items[].serviceCode', 'string'), R('items[].serviceName', 'string'),
    O('items[].doctorCode', 'string'), R('items[].quantity', 'decimal'), R('items[].rate', 'decimal'),
    O('items[].concessionAmount', 'decimal'), R('items[].netAmount', 'decimal'), R('items[].lineStatus', LINE_STATUS),
    R('grossAmount', 'decimal'), R('concessionAmount', 'decimal'), R('adjustmentAmount', 'decimal'),
    R('netAmount', 'decimal'), R('amountReceived', 'decimal'), R('balanceDue', 'decimal'),
    R('payments', 'array'), // may be empty — e.g. a free follow-up
    R('payments[].mode', PAYMENT_MODE), R('payments[].amount', 'decimal'),
    O('payments[].transactionRef', 'string'), R('payments[].paidAt', 'datetime'),
  ];
};

const paymentRefErrors = (p: Record<string, unknown>): string[] => {
  const payments = get(p, 'payments');
  if (!Array.isArray(payments)) return [];
  const errors: string[] = [];
  payments.forEach((pay, i) => {
    if (!pay || typeof pay !== 'object') return;
    const mode = (pay as Record<string, unknown>).mode;
    const ref = (pay as Record<string, unknown>).transactionRef;
    if ((mode === 'CARD' || mode === 'UPI') && (typeof ref !== 'string' || ref === '')) {
      errors.push(`payments[${i}].transactionRef is required for ${mode} payments`);
    }
  });
  return errors;
};

const OP_BILL_GENERATED: EventSpec = {
  recordType: 'BILL',
  recordKey: keyOf('billNo'),
  patientScoped: true,
  visitScoped: true,
  fields: BILL_FIELDS(true),
  conditional: (p) => ({ errors: paymentRefErrors(p) }),
};

const CHANGE_TYPE_FOR_EVENT: Record<string, string> = {
  OP_BILL_AMENDED: 'AMENDED',
  OP_BILL_CANCELLED: 'CANCELLED',
  OP_SERVICE_CANCELLED: 'SERVICE_CANCELLED',
  OP_REFUND_ISSUED: 'REFUND',
};

const billChange = (eventType: string): EventSpec => ({
  recordType: 'BILL',
  recordKey: keyOf('billNo'),
  patientScoped: true,
  visitScoped: true,
  fields: [
    ...BILL_FIELDS(false),
    M('changeType', CHANGE_TYPE), M('changeScope', CHANGE_SCOPE), M('referenceNo', 'string'),
    M('changedAt', 'datetime'), M('changedBy', 'string'), M('reason', 'string'),
    O('changedItems', 'array'), O('changedItems[].lineId', 'string'),
    O('changedItems[].serviceCode', 'string'), O('changedItems[].amount', 'decimal'),
    M('amount', 'decimal'), O('concessionAmount', 'decimal'), O('adjustmentAmount', 'decimal'),
    M('billStatusAfter', BILL_STATUS),
    O('revised.netAmount', 'decimal'), O('revised.amountReceived', 'decimal'), O('revised.balanceDue', 'decimal'),
    O('refundMode', 'string'),
  ],
  conditional: (p) => {
    const required: FieldRule[] = [];
    const errors = paymentRefErrors(p);
    const expected = CHANGE_TYPE_FOR_EVENT[eventType];
    const changeType = get(p, 'changeType');
    if (typeof changeType === 'string' && changeType !== expected) {
      errors.push(`changeType must be ${expected} on ${eventType} (got ${changeType})`);
    }
    if (get(p, 'changeScope') === 'ITEM' || eventType === 'OP_SERVICE_CANCELLED') {
      required.push(
        M('changedItems', 'array1'), M('changedItems[].lineId', 'string'),
        M('changedItems[].serviceCode', 'string'), M('changedItems[].amount', 'decimal'),
      );
    }
    if (eventType === 'OP_BILL_AMENDED') {
      required.push(M('revised.netAmount', 'decimal'), M('revised.amountReceived', 'decimal'), M('revised.balanceDue', 'decimal'));
    }
    if (eventType === 'OP_REFUND_ISSUED') required.push(M('refundMode', 'string'));
    return { required, errors };
  },
});

// ─── Stage 5 — Lab report ────────────────────────────────────────────────
const LAB_ORDER_FIELDS: FieldRule[] = [
  M('orderNo', 'string'), M('orderLineId', 'string'), O('docmindsOrderRef', 'string'),
  M('testCode', 'string'), M('testName', 'string'), M('orderedAt', 'datetime'), O('orderedBy', 'string'),
  O('sampleId', 'string'), O('sampleType', 'string'), O('sampleCollectedAt', 'datetime'), O('sampleCollectedBy', 'string'),
  M('billingStatus', TEST_BILLING_STATUS), O('billNo', 'string'), O('billedAmount', 'decimal'),
];

const SAMPLE_FIELDS: FieldRule[] = [M('sampleCollectedAt', 'datetime')];

// REPORT_RELEASED / REPORT_AMENDED are report-level: one PDF can cover several
// tests (e.g. CBC + lipid profile), each with its own parameters. The report
// fields appear once; each test sits in tests[] with its order line, sample,
// billing and parameters[]. A single-test report is tests[] with one entry.
const REPORT_FIELDS: FieldRule[] = [
  M('reportNo', 'string'),
  M('reportPdf', 'string'), M('resultStatus', RESULT_STATUS), M('reportVersion', 'int'),
  O('reportFileName', 'string'),
  M('reportedAt', 'datetime'), M('reportedBy', 'string'),
  M('verifiedAt', 'datetime'), M('verifiedBy', 'string'),
  O('amendmentReason', 'string'),
  M('tests', 'array1'),
  M('tests[].orderNo', 'string'), M('tests[].orderLineId', 'string'), O('tests[].docmindsOrderRef', 'string'),
  M('tests[].testCode', 'string'), M('tests[].testName', 'string'),
  M('tests[].orderedAt', 'datetime'), O('tests[].orderedBy', 'string'),
  O('tests[].sampleId', 'string'), O('tests[].sampleType', 'string'),
  M('tests[].sampleCollectedAt', 'datetime'), O('tests[].sampleCollectedBy', 'string'),
  M('tests[].billingStatus', TEST_BILLING_STATUS), O('tests[].billNo', 'string'), O('tests[].billedAmount', 'decimal'),
  M('tests[].parameters', 'array1'),
  M('tests[].parameters[].name', 'string'), M('tests[].parameters[].value', 'string'),
  M('tests[].parameters[].unit', 'stringOrEmpty'), M('tests[].parameters[].referenceRange', 'stringOrEmpty'),
  M('tests[].parameters[].method', 'string'), M('tests[].parameters[].abnormalFlag', ABNORMAL_FLAG),
  M('tests[].parameters[].isCritical', 'bool'), O('tests[].parameters[].remarks', 'string'),
];

const reportConditional = (amended: boolean) => (p: Record<string, unknown>): ConditionalResult => {
  const required: FieldRule[] = amended ? [M('amendmentReason', 'string')] : [];
  const errors: string[] = [];
  const tests = get(p, 'tests');
  if (Array.isArray(tests)) {
    const seen = new Set<string>();
    tests.forEach((t, i) => {
      if (!t || typeof t !== 'object') {
        errors.push(`tests[${i}] must be an object`);
        return;
      }
      const test = t as Record<string, unknown>;
      if (test.billingStatus === 'BILLED') {
        if (typeof test.billNo !== 'string' || test.billNo === '') errors.push(`tests[${i}].billNo is required when billingStatus is BILLED`);
        if (test.billedAmount === undefined || test.billedAmount === null) errors.push(`tests[${i}].billedAmount is required when billingStatus is BILLED`);
      }
      if (typeof test.orderLineId === 'string' && test.orderLineId !== '') {
        if (seen.has(test.orderLineId)) errors.push(`tests[${i}].orderLineId "${test.orderLineId}" appears more than once in this report`);
        seen.add(test.orderLineId);
      }
    });
  }
  return { required, errors };
};

const labReport = (amended: boolean): EventSpec => ({
  recordType: 'LAB_REPORT',
  recordKey: keyOf('reportNo'),
  patientScoped: true,
  visitScoped: true,
  fields: REPORT_FIELDS,
  conditional: reportConditional(amended),
});

const lab = (fields: FieldRule[], extra?: (p: Record<string, unknown>) => ConditionalResult): EventSpec => ({
  recordType: 'LAB_ORDER_LINE',
  recordKey: keyOf('orderLineId'),
  patientScoped: true,
  visitScoped: true,
  fields: [...LAB_ORDER_FIELDS, ...fields],
  conditional: (p) => {
    const base: ConditionalResult =
      get(p, 'billingStatus') === 'BILLED'
        ? { required: [M('billNo', 'string'), M('billedAmount', 'decimal')] }
        : {};
    const more = extra ? extra(p) : {};
    return {
      required: [...(base.required ?? []), ...(more.required ?? [])],
      errors: more.errors,
    };
  },
});

// ─── Registry ────────────────────────────────────────────────────────────
export const EVENT_SPECS: Record<string, EventSpec> = {
  ENTITY_CREATED: ENTITY, ENTITY_UPDATED: ENTITY,
  DIVISION_CREATED: DIVISION, DIVISION_UPDATED: DIVISION,
  DEPARTMENT_CREATED: DEPARTMENT, DEPARTMENT_UPDATED: DEPARTMENT,
  STORE_CREATED: STORE, STORE_UPDATED: STORE,
  DOCTOR_CREATED: DOCTOR, DOCTOR_UPDATED: DOCTOR,
  SERVICE_CREATED: SERVICE, SERVICE_UPDATED: SERVICE,
  SERVICE_RENDERING_CREATED: SERVICE_RENDERING, SERVICE_RENDERING_UPDATED: SERVICE_RENDERING,
  NURSING_STATION_CREATED: NURSING_STATION, NURSING_STATION_UPDATED: NURSING_STATION,
  BED_CREATED: BED, BED_UPDATED: BED, BED_STATUS_CHANGED: BED,
  SCHEDULE_CREATED: SCHEDULE, SCHEDULE_UPDATED: SCHEDULE,
  SPONSOR_CREATED: SPONSOR, SPONSOR_UPDATED: SPONSOR,
  ITEM_CREATED: ITEM, ITEM_UPDATED: ITEM,

  PATIENT_REGISTERED,
  PATIENT_UPDATED,

  OP_VISIT_CREATED: OP_VISIT,
  OP_VISIT_UPDATED: OP_VISIT,
  OP_VISIT_CANCELLED,
  DOCTOR_CHANGED,

  OP_BILL_GENERATED,
  OP_BILL_AMENDED: billChange('OP_BILL_AMENDED'),
  OP_BILL_CANCELLED: billChange('OP_BILL_CANCELLED'),
  OP_SERVICE_CANCELLED: billChange('OP_SERVICE_CANCELLED'),
  OP_REFUND_ISSUED: billChange('OP_REFUND_ISSUED'),

  TEST_BILLED: lab([]),
  SAMPLE_COLLECTED: lab(SAMPLE_FIELDS),
  REPORT_RELEASED: labReport(false),
  REPORT_AMENDED: labReport(true),
  TEST_CANCELLED: lab([]),
};
