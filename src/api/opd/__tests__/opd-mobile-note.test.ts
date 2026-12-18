import { appBodyToForm, followUpOnNoteSave, followUpOnStart, hasClinicalContent, legacyNoteSections, shapeAssessment, templateChoice, type NoteContext } from '../opd-mobile-note';
import { mapOpdFormToColumns } from '../opd.controller';

jest.mock('../../../service/prisma-client', () => ({ __esModule: true, default: {} }));

const CTX: NoteContext = {
  creating: true,
  appt: { patientName: 'Asha Rao', age: '34', gender: 'Female', prnNumber: 90001, date: '2026-12-14', department: 'General Medicine' },
  doctor: { name: 'Dr. Nikhil Hegde', kmcNo: 'KMC-1234', department: 'General Medicine' },
  nowTime: '10:30',
};

describe('appBodyToForm → mapOpdFormToColumns (same columns as the web form)', () => {
  it('new note: sections, vitals, extras, follow-up, vaccines and the header', () => {
    const form = appBodyToForm(
      {
        fields: { history: 'Fever 3 days', examination: 'Throat congested', diagnosis: 'Viral pharyngitis', investigation: 'CBC', treatmentPlan: 'Rest, fluids' },
        vitals: { bp: '120/80', pulse: '88', weight: ' 62 ' },
        extras: { dietType: 'Normal Soft diet', npo: false, painScore: '1-3', otherScreening: true, counsellingImplants: false },
        followUp: '1 week',
        vaccinations: [{ vaccine: 'MMR 1', givenOn: '2026-12-14' }, { vaccine: '' }],
      },
      CTX,
    );
    const cols = mapOpdFormToColumns(form);
    expect(cols).toMatchObject({
      name: 'Asha Rao', age: '34', gender: 'Female', uhId: '90001', date: '2026-12-14',
      consultant: 'Dr. Nikhil Hegde', doctorName: 'Dr. Nikhil Hegde', kmcNo: 'KMC-1234', assessmentTime: '10:30',
      history: 'Fever 3 days', examination: 'Throat congested', investigation: 'CBC',
      treatmentPlan: 'Diagnosis: Viral pharyngitis\n\nRest, fluids',
      bp: '120/80', pulse: '88', weight: '62',
      oralDiet: 'Normal Soft diet', npo: false, painScore: '1-3', screeningReq: true, implantCounsel: false,
      followUp: '1 week',
    });
    const vacc = JSON.parse(cols.vaccinations as string);
    expect(vacc).toHaveLength(1);
    expect(vacc[0]).toMatchObject({ vaccine: 'MMR 1', givenOn: '2026-12-14', signedBy: 'Dr. Nikhil Hegde' });
  });

  it('update: only what the app sent; header not rewritten', () => {
    const cols = mapOpdFormToColumns(appBodyToForm({ followUp: '' }, { ...CTX, creating: false }));
    expect(cols.followUp).toBeNull();
    expect(cols.name).toBeUndefined();
    expect(cols.history).toBeUndefined();
    expect(cols.vaccinations).toBeUndefined();
    expect(cols.treatmentPlan).toBeUndefined();
  });

  it('keeps an existing signature on a vaccine row', () => {
    const form = appBodyToForm({ vaccinations: [{ vaccine: 'BCG', signedBy: 'Dr. A' }] }, { ...CTX, creating: false });
    expect((form.vaccinations as any[])[0].signedBy).toBe('Dr. A');
  });

  it('never overwrites a section drawn by hand on the web', () => {
    const form = appBodyToForm({ fields: { history: 'typed', diagnosis: 'x', treatmentPlan: 'y' } }, { ...CTX, creating: false, drawn: ['history', 'treatmentPlan'] });
    expect(form.history).toBeUndefined();
    expect(form.diagnosis).toBeUndefined();
    expect(form.treatmentPlan).toBeUndefined();
  });

  it('rejects an unknown pain score', () => {
    expect(appBodyToForm({ extras: { painScore: '11' } }, { ...CTX, creating: false }).painScore).toBe('');
  });
});

describe('shapeAssessment', () => {
  it('splits the diagnosis out, parses vaccines and the template snapshot', () => {
    const n = shapeAssessment({
      id: 7,
      history: 'Cough', examination: null, investigation: 'X-ray', treatmentPlan: 'Diagnosis: Bronchitis\n\nSyrup',
      bp: '110/70', npo: null, screeningReq: true, followUp: '1 month',
      vaccinations: JSON.stringify([{ vaccine: 'BCG', givenOn: '2026-12-14' }]),
      noteTemplateId: 't1', templatedValues: JSON.stringify({ _schema: [{ key: 'a' }], _values: { a: 'b' } }),
    });
    expect(n.fields).toMatchObject({ history: 'Cough', examination: '', diagnosis: 'Bronchitis', investigation: 'X-ray', treatmentPlan: 'Syrup' });
    expect(n.vitals.bp).toBe('110/70');
    expect(n.extras).toMatchObject({ npo: false, otherScreening: true });
    expect(n.followUp).toBe('1 month');
    expect(n.vaccinations).toEqual([{ vaccine: 'BCG', givenOn: '2026-12-14' }]);
    expect(n.template).toEqual({ schema: [{ key: 'a' }], values: { a: 'b' } });
    expect(n.drawn).toEqual([]);
  });

  it('marks hand-drawn web sections and blanks them', () => {
    const n = shapeAssessment({ id: 1, history: 'data:image/png;base64,xx', vaccinations: 'not json' });
    expect(n.drawn).toEqual(['history']);
    expect(n.fields.history).toBe('');
    expect(n.vaccinations).toEqual([]);
  });
});

describe('app 1.0.0 compatibility (old DoctorNote section names)', () => {
  const OLD = { chiefComplaints: 'Fever 3 days', diagnosis: 'Viral fever', generalExamination: 'Febrile', clinicalNotes: 'No travel', advice: 'Paracetamol, fluids', cvs: 'S1S2 heard', rs: 'Clear', cns: '', pa: 'Soft' };

  it('maps a 1.0 save onto the five sections (nothing dropped)', () => {
    const form = appBodyToForm({ fields: OLD }, { ...CTX, creating: false });
    expect(form).toMatchObject({
      history: 'Fever 3 days\nNotes: No travel',
      examination: 'Febrile\nCVS: S1S2 heard\nRS: Clear\nP/A: Soft',
      diagnosis: 'Viral fever',
      treatmentPlan: 'Paracetamol, fluids',
    });
    expect(form).not.toHaveProperty('investigation');
  });

  it('echoes the note under the old names, and a 1.0 re-save changes nothing', () => {
    const cols = mapOpdFormToColumns(appBodyToForm({ fields: OLD }, { ...CTX, creating: false }));
    const first = shapeAssessment({ id: 3, ...(cols as any) });
    expect(first.fields).toMatchObject({ chiefComplaints: 'Fever 3 days\nNotes: No travel', generalExamination: 'Febrile\nCVS: S1S2 heard\nRS: Clear\nP/A: Soft', diagnosis: 'Viral fever', advice: 'Paracetamol, fluids', clinicalNotes: '', cvs: '' });
    const oldView = Object.fromEntries(['chiefComplaints', 'diagnosis', 'generalExamination', 'clinicalNotes', 'advice', 'cvs', 'rs', 'cns', 'pa'].map((k) => [k, (first.fields as any)[k]]));
    const again = shapeAssessment({ id: 3, ...(mapOpdFormToColumns(appBodyToForm({ fields: oldView }, { ...CTX, creating: false }), cols.treatmentPlan as string) as any) });
    expect(again.fields).toEqual(first.fields);
  });

  it('a current (1.0.1) body is never treated as old, even with the old names echoed back', () => {
    const form = appBodyToForm({ fields: { history: 'H', examination: 'E', diagnosis: 'D', investigation: '', treatmentPlan: 'P', chiefComplaints: 'ignored' } as any }, { ...CTX, creating: false });
    expect(form).toMatchObject({ history: 'H', examination: 'E', diagnosis: 'D', treatmentPlan: 'P' });
  });

  it('a body with only a diagnosis is the current shape (no remapping)', () => {
    expect(appBodyToForm({ fields: { diagnosis: 'X' } }, { ...CTX, creating: false })).toMatchObject({ diagnosis: 'X' });
  });
});

describe('templateChoice / content', () => {
  it('needs both an id and values', () => {
    expect(templateChoice({ noteTemplateId: 't1', templatedValueMap: { a: 1 } })).toEqual({ noteTemplateId: 't1', values: { a: 1 } });
    expect(templateChoice({ noteTemplateId: 't1' })).toBeNull();
    expect(templateChoice({ noteTemplateId: null })).toBeNull();
  });

  it('detects clinical content', () => {
    expect(hasClinicalContent({ history: '  ' }, null)).toBe(false);
    expect(hasClinicalContent({ history: 'x' }, null)).toBe(true);
    expect(hasClinicalContent({}, { values: { a: false, b: '' } })).toBe(false);
    expect(hasClinicalContent({}, { values: { a: ['x'] } })).toBe(true);
  });
});

describe('follow-up flag + free follow-up WhatsApp (same rule as the web)', () => {
  const NEW = { patientType: 'New', type: 'consultation', isfollowup: false };
  const OLD = { patientType: 'Old', type: 'consultation', isfollowup: false };

  it('start: marks and sends only for a new patient', () => {
    expect(followUpOnStart(NEW)).toEqual({ mark: true, send: true });
    expect(followUpOnStart(OLD)).toEqual({ mark: false, send: false });
    expect(followUpOnStart({ ...NEW, type: 'followUp' })).toEqual({ mark: false, send: false });
    expect(followUpOnStart({ ...NEW, isfollowup: true })).toEqual({ mark: false, send: false });
  });

  it('note save: marks any unmarked visit, sends only for a new patient', () => {
    expect(followUpOnNoteSave(OLD, '3 months')).toEqual({ mark: true, send: false });
    expect(followUpOnNoteSave(NEW, '1 week')).toEqual({ mark: true, send: true });
    expect(followUpOnNoteSave({ ...NEW, isfollowup: true }, '1 week')).toEqual({ mark: false, send: false });
    expect(followUpOnNoteSave({ ...OLD, type: 'followUp' }, '1 week')).toEqual({ mark: false, send: false });
    expect(followUpOnNoteSave(NEW, '  ')).toEqual({ mark: false, send: false });
    expect(followUpOnNoteSave(NEW, null)).toEqual({ mark: false, send: false });
  });
});

describe('legacyNoteSections', () => {
  it('lists the filled DoctorNote fields with labels', () => {
    expect(legacyNoteSections({ chiefComplaints: 'Headache', cvs: '', advice: 'Rest', pa: 'data:image/png' })).toEqual([
      { label: 'Chief complaints', value: 'Headache' },
      { label: 'Advice', value: 'Rest' },
    ]);
  });
});
