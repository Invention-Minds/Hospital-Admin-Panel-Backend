jest.mock('../../../service/prisma-client', () => ({ __esModule: true, default: {} }));

import { shapeIcuNote, shapeLegacyOpdNote, shapeOpdNote, shapeWardNote, templateLines } from '../clinical-notes';

describe("dietitian's view of doctors' notes", () => {
  it('ward progress note: SOAP lines, vitals, blanks dropped', () => {
    const n = shapeWardNote({
      id: 'p1', date: new Date('2026-12-14T04:00:00Z'), doctorName: 'Dr. K',
      subjective: 'Poor appetite', objective: '', assessment: 'Post-op day 2', plan: 'Soft diet, advance as tolerated',
      nursingNotes: null, vitalsBP: '120/80', vitalsHR: '88', vitalsTemp: null, vitalsSpO2: '97', vitalsRR: null,
    });
    expect(n.kind).toBe('ward');
    expect(n.vitals).toBe('BP 120/80 · HR 88 · SpO2 97');
    expect(n.lines).toEqual([
      { label: 'Subjective', value: 'Poor appetite' },
      { label: 'Assessment', value: 'Post-op day 2' },
      { label: 'Plan', value: 'Soft diet, advance as tolerated' },
    ]);
  });

  it('ICU note keeps the ICU day and trajectory', () => {
    const n = shapeIcuNote({ id: 'i1', noteDate: new Date(), icuDayNumber: 3, trajectory: 'improving', doctorName: 'Dr. I', subjective: 'a', objective: 'b', assessment: 'c', plan: 'NPO' });
    expect(n).toMatchObject({ kind: 'icu', icuDay: 3, trajectory: 'improving' });
    expect(n.lines.at(-1)).toEqual({ label: 'Plan', value: 'NPO' });
  });

  it('OPD note: diagnosis split out of the plan, drawings named, follow-up last', () => {
    const n = shapeOpdNote({
      id: 9, date: '2026-12-01', doctorName: 'Dr. N', department: 'Medicine',
      history: 'data:image/png;base64,xx', examination: 'Pallor', treatmentPlan: 'Diagnosis: Anaemia\n\nIron, high-protein diet', followUp: '1 month',
    });
    expect(n.lines).toEqual([
      { label: 'History', value: '(drawn by hand — see the web record)' },
      { label: 'Examination', value: 'Pallor' },
      { label: 'Diagnosis', value: 'Anaemia' },
      { label: 'Treatment plan', value: 'Iron, high-protein diet' },
      { label: 'Follow-up', value: '1 month' },
    ]);
  });

  it('template values become labelled lines in the author order', () => {
    const t = JSON.stringify({
      _schema: [
        { key: 'b', label: 'Complaints', type: 'multiselect', order: 2 },
        { key: 'a', label: 'Diet advice', type: 'textarea', order: 1 },
        { key: 'c', label: 'Diabetic', type: 'checkbox', order: 3 },
        { key: 'd', label: 'Sugars', type: 'table', order: 4 },
        { key: 'e', label: 'Empty', type: 'text', order: 5 },
      ],
      _values: { a: 'Low salt', b: ['Fever', 'Cough'], c: true, d: { Fasting: { Value: '140' }, PP: { Value: '' } }, e: '' },
    });
    expect(templateLines(t)).toEqual([
      { label: 'Diet advice', value: 'Low salt' },
      { label: 'Complaints', value: 'Fever, Cough' },
      { label: 'Diabetic', value: 'Yes' },
      { label: 'Sugars', value: 'Fasting: Value 140' },
    ]);
    expect(templateLines('not json')).toEqual([]);
  });

  it('older DoctorNote shows its labelled fields', () => {
    const n = shapeLegacyOpdNote({ id: 3, date: '2026-11-02', chiefComplaints: 'Headache', advice: 'Rest' }, 'Dr. Old');
    expect(n).toMatchObject({ id: 'dn-3', doctorName: 'Dr. Old' });
    expect(n.lines.map((l) => l.label)).toEqual(['Chief complaints', 'Advice']);
  });
});
