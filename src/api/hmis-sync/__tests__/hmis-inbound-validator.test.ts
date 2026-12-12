/**
 * OPD Phase 1 inbound event validation — rules from the Phase 1 data
 * requirements document, as encoded in hmis-inbound.spec.ts.
 */
import { validateHmisEvent } from '../hmis-inbound.validator';

const common = (eventType: string, extra: Record<string, unknown> = {}) => ({
  eventId: `EVT-${eventType}-1`,
  eventType,
  eventTime: '2026-12-07T10:30:00+05:30',
  sequenceNo: 1,
  doneBy: { userId: 'U100', name: 'Front Desk 1' },
  ...extra,
});

const patient = () =>
  common('PATIENT_REGISTERED', {
    prn: 'PRN0001',
    firstName: 'Test',
    lastName: 'Patient',
    dateOfBirth: '1990-05-14',
    gender: 'F',
    nationality: 'Indian',
    isForeigner: false,
    mobile: '9000000001',
    bloodGroup: 'O+',
    fullName: 'Ms Test Patient',
    address: { line1: '1 Test Road', city: 'Bengaluru', district: 'Bengaluru Urban', state: 'Karnataka', pincode: '560001' },
    registeredAt: '2026-12-07T10:29:00+05:30',
    registeredBy: 'U100',
  });

const visit = (extra: Record<string, unknown> = {}) =>
  common('OP_VISIT_CREATED', {
    prn: 'PRN0001',
    visitNo: 'OPV0001',
    visitType: 'FIRST_VISIT',
    visitDateTime: '2026-12-07T10:35:00+05:30',
    visitStatus: 'ACTIVE',
    schedule: { id: 'SCH1', shortDescription: 'GEN', description: 'General tariff' },
    payCategory: 'SELF',
    department: { code: 'D01', name: 'General Medicine' },
    doctor: { code: 'DR01', name: 'Dr Test' },
    service: { code: 'CONS01', name: 'Consultation' },
    ...extra,
  });

const bill = (extra: Record<string, unknown> = {}) =>
  common('OP_BILL_GENERATED', {
    prn: 'PRN0001',
    visitNo: 'OPV0001',
    billStatus: 'BILLED',
    billNo: 'B0001',
    billDateTime: '2026-12-07T10:40:00+05:30',
    preparedBy: 'U200',
    payCategory: 'SELF',
    items: [{
      lineId: 'B0001-1', serviceCode: 'CONS01', serviceName: 'Consultation',
      quantity: 1, rate: 500, netAmount: 500, lineStatus: 'BILLED',
    }],
    grossAmount: 500, concessionAmount: 0, adjustmentAmount: 0, netAmount: 500,
    amountReceived: 500, balanceDue: 0,
    payments: [{ mode: 'UPI', amount: 500, transactionRef: 'UPI123', paidAt: '2026-12-07T10:41:00+05:30' }],
    ...extra,
  });

describe('validateHmisEvent', () => {
  it('accepts a complete patient registration and derives the record key', () => {
    const r = validateHmisEvent(patient());
    expect(r.errors).toEqual([]);
    expect(r.meta).toMatchObject({ eventId: 'EVT-PATIENT_REGISTERED-1', recordType: 'PATIENT', recordKey: 'PRN0001', prn: 'PRN0001' });
    expect(r.meta.sequenceNo).toBe(BigInt(1));
  });

  it('lists every missing mandatory field', () => {
    const p = patient() as Record<string, unknown>;
    delete p.mobile;
    delete p.registeredAt;
    const r = validateHmisEvent(p);
    expect(r.errors).toEqual(expect.arrayContaining(['mobile is required', 'registeredAt is required']));
  });

  it('rejects numeric IDs — IDs and codes are always text', () => {
    const r = validateHmisEvent({ ...patient(), prn: 1234 });
    expect(r.errors).toContain('prn must be non-empty text');
  });

  it('requires dateOfBirth or age, and passportNo for foreigners', () => {
    const p = patient() as Record<string, unknown>;
    delete p.dateOfBirth;
    p.isForeigner = true;
    const r = validateHmisEvent(p);
    expect(r.errors).toEqual(expect.arrayContaining([
      'dateOfBirth or age (age.value + age.unit) is required',
      'passportNo is required',
    ]));
  });

  it('rejects a date-time without a time zone offset', () => {
    const r = validateHmisEvent({ ...patient(), eventTime: '2026-12-07T10:30:00' });
    expect(r.errors[0]).toMatch(/^eventTime must be an ISO 8601 date-time/);
  });

  it('does not require prn on masters', () => {
    const r = validateHmisEvent(common('DOCTOR_CREATED', {
      doctorCode: 'DR01', doctorName: 'Dr Test', departmentCode: 'D01', isActive: true,
    }));
    expect(r.errors).toEqual([]);
    expect(r.meta).toMatchObject({ recordType: 'DOCTOR', recordKey: 'DR01' });
  });

  it('rejects an unknown eventType', () => {
    const r = validateHmisEvent(common('SOMETHING_ELSE'));
    expect(r.errors).toContain('Unknown eventType "SOMETHING_ELSE"');
  });

  it('requires sponsor details on sponsor visits; authorisationNo is only a warning', () => {
    const r = validateHmisEvent(visit({ payCategory: 'SPONSOR' }));
    expect(r.errors).toEqual(expect.arrayContaining([
      'sponsor.shortName is required', 'sponsor.name is required', 'sponsor.type is required',
    ]));
    expect(r.warnings).toEqual(['authorisationNo is required']);
  });

  it('requires the original visit on a follow-up', () => {
    const r = validateHmisEvent(visit({ visitType: 'FOLLOW_UP_VISIT' }));
    expect(r.errors).toEqual(expect.arrayContaining(['followUpOfVisitNo is required', 'followUpValidTill is required']));
  });

  it('accepts a complete bill and points at the exact bad line', () => {
    expect(validateHmisEvent(bill()).errors).toEqual([]);
    const bad = bill({
      items: [
        { lineId: 'B0001-1', serviceCode: 'CONS01', serviceName: 'Consultation', quantity: 1, rate: 500, netAmount: 500, lineStatus: 'BILLED' },
        { lineId: 'B0001-2', serviceCode: 'CBC', serviceName: 'CBC', quantity: 1, rate: 300, netAmount: 300.555, lineStatus: 'BILLED' },
      ],
    });
    expect(validateHmisEvent(bad).errors).toEqual(['items[1].netAmount must be an amount with at most 2 decimal places']);
  });

  it('requires transactionRef for card and UPI payments, and allows no payments', () => {
    const noRef = bill({ payments: [{ mode: 'CARD', amount: 500, paidAt: '2026-12-07T10:41:00+05:30' }] });
    expect(validateHmisEvent(noRef).errors).toContain('payments[0].transactionRef is required for CARD payments');
    expect(validateHmisEvent(bill({ payments: [], amountReceived: 0, balanceDue: 0 })).errors).toEqual([]);
  });

  it('checks a bill change event: changeType must match, item scope needs changed lines', () => {
    const r = validateHmisEvent(common('OP_SERVICE_CANCELLED', {
      prn: 'PRN0001', visitNo: 'OPV0001', billNo: 'B0001',
      changeType: 'AMENDED', changeScope: 'ITEM', referenceNo: 'CN0001',
      changedAt: '2026-12-07T11:00:00+05:30', changedBy: 'U200', reason: 'Test not done',
      amount: 300, billStatusAfter: 'BILLED',
    }));
    expect(r.errors).toEqual(expect.arrayContaining([
      'changeType must be SERVICE_CANCELLED on OP_SERVICE_CANCELLED (got AMENDED)',
      'changedItems is required',
    ]));
    expect(r.meta).toMatchObject({ recordType: 'BILL', recordKey: 'B0001' });
  });

  it('keeps per-test events single-test', () => {
    const order = {
      prn: 'PRN0001', visitNo: 'OPV0001', orderNo: 'LO1', orderLineId: 'LO1-1',
      testCode: 'CBC', testName: 'Complete Blood Count', orderedAt: '2026-12-07T10:45:00+05:30',
      billingStatus: 'UNBILLED',
    };
    expect(validateHmisEvent(common('TEST_BILLED', order)).errors).toEqual([]);
    expect(validateHmisEvent(common('SAMPLE_COLLECTED', order)).errors).toEqual(['sampleCollectedAt is required']);
  });

  const param = (name: string, value: string, unit = 'g/dL', referenceRange = '1-2') => ({
    name, value, unit, referenceRange, method: 'Analyser', abnormalFlag: 'N', isCritical: false,
  });
  const reportTest = (orderLineId: string, testCode: string, parameters: unknown[]) => ({
    orderNo: 'LO1', orderLineId, testCode, testName: testCode,
    orderedAt: '2026-12-07T10:45:00+05:30', sampleCollectedAt: '2026-12-07T11:10:00+05:30',
    billingStatus: 'BILLED', billNo: 'B0001', billedAmount: 300,
    parameters,
  });
  const report = (tests: unknown[], extra: Record<string, unknown> = {}) =>
    common('REPORT_RELEASED', {
      prn: 'PRN0001', visitNo: 'OPV0001', reportNo: 'RPT0001',
      reportPdf: 'JVBERi0xLjQK', resultStatus: 'FINAL', reportVersion: 1,
      reportedAt: '2026-12-07T13:50:00+05:30', reportedBy: 'LAB1',
      verifiedAt: '2026-12-07T13:58:00+05:30', verifiedBy: 'PATH1',
      tests,
      ...extra,
    });

  it('accepts one report holding several tests with several parameters each', () => {
    const r = validateHmisEvent(report([
      reportTest('LO1-1', 'CBC', [param('Haemoglobin', '13.2'), param('WBC', '7.1'), param('Platelets', '250')]),
      reportTest('LO1-2', 'LIPID', [param('Cholesterol', '180'), param('HDL', '45'), param('LDL', '110'), param('Triglycerides', '140')]),
    ]));
    expect(r.errors).toEqual([]);
    expect(r.meta).toMatchObject({ recordType: 'LAB_REPORT', recordKey: 'RPT0001' });
  });

  it('accepts a qualitative parameter with empty unit and range', () => {
    const r = validateHmisEvent(report([reportTest('LO1-1', 'URINE', [param('Colour', 'Pale yellow', '', '')])]));
    expect(r.errors).toEqual([]);
  });

  it('points at the exact test and parameter that is wrong', () => {
    const bad = { ...param('LDL', '110'), abnormalFlag: 'HIGH' };
    const noBill = { ...reportTest('LO1-2', 'LIPID', [param('HDL', '45'), bad]), billNo: undefined };
    const r = validateHmisEvent(report([reportTest('LO1-1', 'CBC', [param('Haemoglobin', '13.2')]), noBill]));
    expect(r.errors).toEqual(expect.arrayContaining([
      'tests[1].parameters[1].abnormalFlag must be one of N, L, H, LL, HH',
      'tests[1].billNo is required when billingStatus is BILLED',
    ]));
  });

  it('rejects a report with no tests, a test with no parameters, or a repeated order line', () => {
    expect(validateHmisEvent(report([])).errors).toContain('tests must be a list with at least one entry');
    expect(validateHmisEvent(report([reportTest('LO1-1', 'CBC', [])])).errors)
      .toContain('tests[0].parameters must be a list with at least one entry');
    const twice = report([
      reportTest('LO1-1', 'CBC', [param('Haemoglobin', '13.2')]),
      reportTest('LO1-1', 'CBC', [param('Haemoglobin', '13.2')]),
    ]);
    expect(validateHmisEvent(twice).errors).toContain('tests[1].orderLineId "LO1-1" appears more than once in this report');
  });

  it('requires a reason on an amended report', () => {
    const r = validateHmisEvent({
      ...report([reportTest('LO1-1', 'CBC', [param('Haemoglobin', '13.2')])], { resultStatus: 'AMENDED', reportVersion: 2 }),
      eventType: 'REPORT_AMENDED',
    });
    expect(r.errors).toEqual(['amendmentReason is required']);
  });
});
