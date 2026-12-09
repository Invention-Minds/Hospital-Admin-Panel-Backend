/**
 * renderVisitSummaryForAppointment — the visit-summary PDF the web's "Send on
 * WhatsApp" and "Print" use, in the doctor mobile app's design
 * (renderOpdNotePdf). Note source: the web OPD assessment for the appointment,
 * else the DoctorNote for the same PRN + date.
 */

const prismaMock = {
  appointment: { findUnique: jest.fn(), findFirst: jest.fn() },
  patientDetails: { findUnique: jest.fn() },
  oPDAssessment: { findFirst: jest.fn() },
  doctorNote: { findFirst: jest.fn(), findUnique: jest.fn() },
  doctor: { findUnique: jest.fn(), findFirst: jest.fn() },
  investigationOrder: { findMany: jest.fn() },
  prescription: { findMany: jest.fn() },
};
jest.mock('../prisma-client', () => ({ __esModule: true, default: prismaMock }));

const renderOpdNotePdf = jest.fn();
jest.mock('../record-pdf.service', () => ({
  renderOpdNotePdf: (...a: unknown[]) => renderOpdNotePdf(...a),
  renderReportPdf: jest.fn(), renderPrescriptionPdf: jest.fn(),
}));
jest.mock('../record-access.service', () => ({ PRIVATE_DIR: '/tmp', savePrivateFile: jest.fn() }));
jest.mock('../../api/ipd/discharge-pdf-generator', () => ({ generateDischargePDF: jest.fn() }));

import { renderVisitSummaryForAppointment, VisitSummaryError } from '../record-builder.service';

const APPT = {
  id: 5902, prnNumber: 9900007, patientName: 'Booked Name', phoneNumber: '9000000001',
  date: '2026-12-01', doctorName: 'Dr. Booked', department: 'Cardiology', age: '24', gender: 'Male',
};

beforeEach(() => {
  jest.clearAllMocks();
  prismaMock.appointment.findUnique.mockResolvedValue({ ...APPT });
  prismaMock.appointment.findFirst.mockResolvedValue({ BPs: '130', BPd: '85', pulse: '72', spo2: null, temp: null, weight: null, RR: null, age: '24', gender: 'Male', department: 'Cardiology' });
  prismaMock.patientDetails.findUnique.mockResolvedValue({ name: 'Registered Name' });
  prismaMock.oPDAssessment.findFirst.mockResolvedValue(null);
  prismaMock.doctorNote.findFirst.mockResolvedValue(null);
  prismaMock.investigationOrder.findMany.mockResolvedValue([{ labTests: [{ description: 'CBC' }], radiologyTests: [{ description: 'Chest X-ray' }] }]);
  prismaMock.prescription.findMany.mockResolvedValue([{ tablets: [{ brandName: 'Dolo 650', genericName: 'Paracetamol', frequency: '1-0-1', duration: '3 days', instructions: null }] }]);
  renderOpdNotePdf.mockResolvedValue(Buffer.from('%PDF-1.3'));
});

describe('web OPD assessment', () => {
  const assessment = {
    id: 29, appointmentId: 5902, doctorName: 'Dr. Keerthu', consultant: 'Dr. C', department: 'Cardiology', age: '24', gender: 'Male',
    bp: '120/80', pulse: '', hr: '80', spo2: '98', temp: '98.6', rr: '16', weight: '70',
    history: 'Fever 3 days', examination: 'Chest clear', investigation: 'CBC', treatmentPlan: 'Rest',
    noteTemplateId: null, templatedValues: null,
  };

  it('renders the mobile design with the four web sections, vitals, tests and medicines', async () => {
    prismaMock.oPDAssessment.findFirst.mockResolvedValue(assessment);

    const out = await renderVisitSummaryForAppointment(5902);

    expect(prismaMock.oPDAssessment.findFirst).toHaveBeenCalledWith({ where: { appointmentId: 5902 }, orderBy: { id: 'desc' } });
    const input = renderOpdNotePdf.mock.calls[0][0];
    expect(input).toMatchObject({
      patientName: 'Registered Name', prn: 9900007, doctorName: 'Dr. Keerthu', date: '2026-12-01',
      age: '24', gender: 'Male', department: 'Cardiology', template: null,
      vitals: 'BP 120/80   Pulse 80   SpO2 98%   Temp 98.6   RR 16   Weight 70 kg',
      investigations: ['CBC', 'Chest X-ray'],
      medicines: [{ name: 'Dolo 650', frequency: '1-0-1', duration: '3 days', instructions: null }],
    });
    expect(input.sections).toEqual([
      { label: 'History', value: 'Fever 3 days' },
      { label: 'Examination', value: 'Chest clear' },
      { label: 'Investigation', value: 'CBC' },
      { label: 'Treatment plan', value: 'Rest' },
    ]);
    expect(out).toMatchObject({ fileName: 'VisitSummary_2026-12-01.pdf', doctorName: 'Dr. Keerthu' });
    expect(out.appointment.prnNumber).toBe(9900007);
  });

  it('prints the diagnosis line in the Diagnosis box, not inside the treatment plan', async () => {
    prismaMock.oPDAssessment.findFirst.mockResolvedValue({ ...assessment, treatmentPlan: 'Diagnosis: Viral fever\n\nRest' });
    await renderVisitSummaryForAppointment(5902);
    const input = renderOpdNotePdf.mock.calls[0][0];
    expect(input.diagnosis).toBe('Viral fever');
    expect(input.sections[3]).toEqual({ label: 'Treatment plan', value: 'Rest' });
  });

  it('falls back to the appointment vitals when the note has none', async () => {
    prismaMock.oPDAssessment.findFirst.mockResolvedValue({ ...assessment, bp: '', pulse: '', hr: '', spo2: '', temp: '', rr: '', weight: '' });
    await renderVisitSummaryForAppointment(5902);
    expect(renderOpdNotePdf.mock.calls[0][0].vitals).toBe('BP 130/85   Pulse 72');
  });

  it('passes a template note as the template (same as mobile)', async () => {
    const tv = JSON.stringify({ _schema: [{ key: 'cc', label: 'Chief Complaints', type: 'textarea' }], _values: { cc: 'Cough' } });
    prismaMock.oPDAssessment.findFirst.mockResolvedValue({ ...assessment, noteTemplateId: 'tpl', templatedValues: tv });
    await renderVisitSummaryForAppointment(5902);
    expect(renderOpdNotePdf.mock.calls[0][0].template).toEqual({
      fields: [{ key: 'cc', label: 'Chief Complaints', type: 'textarea' }], values: { cc: 'Cough' },
    });
  });

  it('doctor name falls back to the consultant, then the booked doctor', async () => {
    prismaMock.oPDAssessment.findFirst.mockResolvedValue({ ...assessment, doctorName: ' ' });
    expect((await renderVisitSummaryForAppointment(5902)).doctorName).toBe('Dr. C');
    prismaMock.oPDAssessment.findFirst.mockResolvedValue({ ...assessment, doctorName: null, consultant: '' });
    expect((await renderVisitSummaryForAppointment(5902)).doctorName).toBe('Dr. Booked');
  });
});

describe('two consultants, same patient, same day', () => {
  const assessment = {
    id: 29, appointmentId: 5902, doctorName: 'Dr. Nikhil Hegde', consultant: '', department: 'Orthopedics', age: '24', gender: 'Male',
    bp: '', pulse: '', hr: '', spo2: '', temp: '', rr: '', weight: '',
    history: 'Low back pain', examination: '', investigation: '', treatmentPlan: '', noteTemplateId: null, templatedValues: null,
  };
  const tab = (brandName: string) => ({ brandName, genericName: brandName, frequency: '1-0-1', duration: '5 days', instructions: '', quantity: 10, quantityUnit: null });

  beforeEach(() => {
    prismaMock.appointment.findUnique.mockResolvedValue({ ...APPT, doctorId: 12, doctorName: 'Dr. Nikhil Hegde' });
    prismaMock.oPDAssessment.findFirst.mockResolvedValue(assessment);
    prismaMock.doctor.findUnique.mockResolvedValue({ id: 12, name: 'Nikhil Hegde', userId: 501, signUrl: null, kmcNumber: null });
    prismaMock.prescription.findMany.mockResolvedValue([
      { prescribedBy: 'Dr. Apoorva M', prescribedById: '88', tablets: [tab('0.45% Normal Saline'), tab('DOLO')] },
      { prescribedBy: 'Dr. Nikhil Hegde', prescribedById: '501', tablets: [tab('ZERODOL SP TAB')] }, // saved with the user id
      { prescribedBy: 'Dr. Nikhil Hegde', prescribedById: 'x', tablets: [tab('DISPERZYME TAB')] },  // matched by name
    ]);
  });

  it('prints only the visit doctor\'s medicines', async () => {
    await renderVisitSummaryForAppointment(5902);
    const names = renderOpdNotePdf.mock.calls[0][0].medicines.map((m: { name: string }) => m.name);
    expect(names).toEqual(['ZERODOL SP TAB', 'DISPERZYME TAB']);
  });

  it('asks only for the visit doctor\'s investigation orders', async () => {
    await renderVisitSummaryForAppointment(5902);
    expect(prismaMock.investigationOrder.findMany.mock.calls[0][0].where).toEqual({ prn: '9900007', date: '2026-12-01', doctorId: 12 });
  });

  it('keeps today\'s behaviour when the visit has no doctor on record', async () => {
    prismaMock.appointment.findUnique.mockResolvedValue({ ...APPT, doctorId: null, doctorName: '' });
    prismaMock.oPDAssessment.findFirst.mockResolvedValue({ ...assessment, doctorName: '' });
    prismaMock.doctor.findUnique.mockResolvedValue(null);
    await renderVisitSummaryForAppointment(5902);
    expect(renderOpdNotePdf.mock.calls[0][0].medicines).toHaveLength(4);
  });
});

describe('mobile / legacy DoctorNote', () => {
  it('uses the DoctorNote for the same PRN + date when there is no web assessment', async () => {
    const note = { id: 77, prn: 9900007, date: '2026-12-01', doctorId: 7, chiefComplaints: 'Cough', diagnosis: 'URTI', generalExamination: null, clinicalNotes: null, advice: 'Fluids', cvs: null, rs: null, cns: null, pa: null, noteTemplateId: null, templatedValues: null };
    prismaMock.doctorNote.findFirst.mockResolvedValue(note);
    prismaMock.doctorNote.findUnique.mockResolvedValue(note);
    prismaMock.doctor.findUnique.mockResolvedValue({ name: 'Dr. Keerthu', departmentName: 'Cardiology' });

    const out = await renderVisitSummaryForAppointment(5902);

    expect(prismaMock.doctorNote.findFirst).toHaveBeenCalledWith({ where: { prn: 9900007, date: '2026-12-01' }, orderBy: { id: 'desc' } });
    expect(renderOpdNotePdf.mock.calls[0][0]).toMatchObject({ chiefComplaints: 'Cough', diagnosis: 'URTI', advice: 'Fluids', doctorName: 'Dr. Keerthu' });
    expect(renderOpdNotePdf.mock.calls[0][0]).not.toHaveProperty('sections');
    expect(out.doctorName).toBe('Dr. Keerthu');
  });
});

describe('errors', () => {
  const expectError = async (status: number) => {
    const p = renderVisitSummaryForAppointment(5902);
    await expect(p).rejects.toBeInstanceOf(VisitSummaryError);
    await expect(p).rejects.toMatchObject({ status });
  };

  it('404 for an unknown appointment', async () => {
    prismaMock.appointment.findUnique.mockResolvedValue(null);
    await expectError(404);
  });

  it('400 for an appointment without a PRN', async () => {
    prismaMock.appointment.findUnique.mockResolvedValue({ ...APPT, prnNumber: null });
    await expectError(400);
  });

  it('409 when the visit has no saved note at all', async () => {
    await expectError(409);
    expect(renderOpdNotePdf).not.toHaveBeenCalled();
  });
});
