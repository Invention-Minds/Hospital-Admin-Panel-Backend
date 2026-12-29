import path from 'path';
import prisma from './prisma-client';
import { PRIVATE_DIR, savePrivateFile } from './record-access.service';
import { resolveStoredFilePath } from './local-file-store';
import { renderReportPdf, renderOpdNotePdf, renderPrescriptionPdf, type TemplateFieldDef } from './record-pdf.service';
import { generateDischargePDF } from '../api/ipd/discharge-pdf-generator';
import { splitPlan } from '../api/opd/opd-diagnosis';
import { parseLaterality } from '../api/investigation/investigation.controller';
import { allergyPrintText, followUpPrintText, vaccinationPrintRows } from '../api/opd/opd-followup-vaccination';
import { normalizeDoctorName } from './doctor-name-match';

// Single place that turns a record reference into a PDF on PRIVATE storage.
// Used by both the WhatsApp bot ("My Records") and the push/journey engine, so
// the two can never drift apart.

export type RecordKind = 'REC_REPORTS' | 'REC_OPD' | 'REC_RX' | 'REC_DISCHARGE';

export interface BuiltRecord {
  filePath: string;
  fileName: string;
}

export async function buildRecordFile(
  kind: string,
  ref: string,
  prn: number,
  patientName: string,
): Promise<BuiltRecord | null> {
  if (kind === 'REC_REPORTS') {
    const r = await prisma.investigationResult.findUnique({ where: { id: Number(ref) } });
    if (!r) return null;
    const buf = await renderReportPdf({
      patientName, prn, testName: r.testName, department: r.department,
      reportedAt: r.reportedAt, result: r.result, unit: r.unit, referenceRange: r.referenceRange,
      findings: r.findings, impression: r.impression,
    });
    const fileName = `Report-${r.testName}.pdf`.replace(/\s+/g, '-');
    return { filePath: savePrivateFile(buf, fileName).filePath, fileName };
  }

  if (kind === 'REC_OPD') {
    const buf = await renderDoctorNotePdf(Number(ref), prn, patientName);
    if (!buf) return null;
    const fileName = `Consultation-${buf.date || ref}.pdf`.replace(/\s+/g, '-');
    return { filePath: savePrivateFile(buf.buffer, fileName).filePath, fileName };
  }

  if (kind === 'REC_RX') {
    const p = await prisma.prescription.findUnique({ where: { prescriptionId: ref }, include: { tablets: true } });
    if (!p) return null;
    const buf = await renderPrescriptionPdf({
      patientName, prn, prescribedBy: p.prescribedBy, prescribedDate: p.prescribedDate,
      prescriptionId: p.prescriptionId, tablets: p.tablets, remarks: p.remarks,
    });
    const fileName = `Prescription-${p.prescriptionId}.pdf`;
    return { filePath: savePrivateFile(buf, fileName).filePath, fileName };
  }

  if (kind === 'REC_DISCHARGE') {
    const filePath = await generateDischargePDF(ref, PRIVATE_DIR); // ref = admissionId
    return { filePath, fileName: path.basename(filePath) };
  }

  return null;
}

type NoteTemplate = { fields: TemplateFieldDef[]; values: Record<string, unknown> };

function parseTemplate(noteTemplateId: string | null, templatedValues: string | null): NoteTemplate | null {
  if (!noteTemplateId || !templatedValues) return null;
  try {
    const t = JSON.parse(templatedValues) as { _schema?: TemplateFieldDef[]; _values?: Record<string, unknown> };
    return Array.isArray(t._schema) && t._schema.length ? { fields: t._schema, values: t._values ?? {} } : null;
  } catch {
    return null;
  }
}

const nonBlank = (v: unknown): string | undefined => (v != null && String(v).trim() ? String(v).trim() : undefined);

/** "BP 120/80   Pulse 80 …" — the renderer splits chips on runs of spaces. */
function vitalsLine(v: { bp?: string; pulse?: string; spo2?: string; temp?: string; rr?: string; weight?: string }): string {
  return [
    v.bp ? `BP ${v.bp}` : null,
    v.pulse ? `Pulse ${v.pulse}` : null,
    v.spo2 ? `SpO2 ${v.spo2.replace(/%$/, '')}%` : null,
    v.temp ? `Temp ${v.temp}` : null,
    v.rr ? `RR ${v.rr}` : null,
    v.weight ? `Weight ${v.weight.replace(/\s*kg$/i, '')} kg` : null,
  ].filter(Boolean).join('   ');
}

/** The visit's doctor, for keeping another consultant's same-day orders/medicines out. */
type VisitDoctor = { id?: number | null; name?: string | null };

/**
 * Was this prescription written by the visit's doctor? Prescriptions carry no
 * appointment link: web saves the Doctor id or the user id in prescribedById,
 * mobile the user id, and both save the doctor's name in prescribedBy.
 */
function prescribedByDoctor(
  rx: { prescribedBy: string; prescribedById: string | null },
  doc: { id: number; name: string; userId: number | null },
): boolean {
  const byId = rx.prescribedById?.trim();
  if (byId && (byId === String(doc.id) || (doc.userId != null && byId === String(doc.userId)))) return true;
  const name = normalizeDoctorName(rx.prescribedBy);
  return !!name && name === normalizeDoctorName(doc.name);
}

/**
 * The rest of a visit (same PRN, same date): appointment vitals, tests ordered,
 * medicines. When the visit's doctor is known, only THAT doctor's tests and
 * medicines are included — a patient seen by two consultants the same day must
 * not get the other consultant's prescription on this summary.
 */
async function loadVisitExtras(prn: number, date: string, visitDoctor?: VisitDoctor) {
  const doc = visitDoctor?.id
    ? await prisma.doctor.findUnique({ where: { id: visitDoctor.id }, select: { id: true, name: true, userId: true } })
    : nonBlank(visitDoctor?.name)
      ? await prisma.doctor.findFirst({ where: { name: visitDoctor!.name!.trim() }, select: { id: true, name: true, userId: true } })
      : null;
  const [appt, orders, rx] = await Promise.all([
    prisma.appointment.findFirst({
      where: { prnNumber: prn, date },
      orderBy: { id: 'desc' },
      select: { BPs: true, BPd: true, pulse: true, spo2: true, temp: true, weight: true, RR: true, age: true, gender: true, department: true },
    }),
    prisma.investigationOrder.findMany({
      where: { prn: String(prn), date, ...(doc ? { doctorId: doc.id } : {}) },
      select: { radLaterality: true, labTests: { select: { description: true } }, radiologyTests: { select: { id: true, description: true } } },
    }),
    prisma.prescription.findMany({
      where: { prn: String(prn), prescribedDate: date },
      select: {
        prescribedBy: true, prescribedById: true, remarks: true,
        tablets: { select: { brandName: true, genericName: true, frequency: true, duration: true, instructions: true, quantity: true, quantityUnit: true }, orderBy: { id: 'asc' } },
      },
    }).then((rows) => (doc ? rows.filter((p) => prescribedByDoctor(p, doc)) : rows)),
  ]);
  const apptVitals = appt
    ? vitalsLine({
        bp: appt.BPs && appt.BPd ? `${appt.BPs}/${appt.BPd}` : undefined,
        pulse: nonBlank(appt.pulse), spo2: nonBlank(appt.spo2), temp: nonBlank(appt.temp),
        rr: nonBlank(appt.RR), weight: nonBlank(appt.weight),
      })
    : '';
  return {
    appt,
    apptVitals,
    investigations: orders.flatMap((o) => {
      const sides = parseLaterality(o.radLaterality);
      return [
        ...o.labTests.map((t) => t.description),
        // "Chest X-ray PA – Right" when the doctor chose a side.
        ...o.radiologyTests.map((t) => (sides[String(t.id)] ? `${t.description} – ${sides[String(t.id)]}` : t.description)),
      ];
    }),
    medicines: rx.flatMap((p) => p.tablets).map((t) => ({
      name: t.brandName || t.genericName, frequency: t.frequency, duration: t.duration, instructions: t.instructions,
      quantity: t.quantity, quantityUnit: t.quantityUnit,
    })),
    medicineRemarks: rx.map((p) => p.remarks),
  };
}

/** Signature image path (local stored files only) + KMC no. for the doctor block. */
async function doctorSignature(doctorId: number | null | undefined, noteKmc?: string | null) {
  const d = doctorId
    ? await prisma.doctor.findUnique({ where: { id: doctorId }, select: { signUrl: true, kmcNumber: true } })
    : null;
  return {
    doctorKmc: nonBlank(noteKmc) ?? nonBlank(d?.kmcNumber) ?? null,
    doctorSignPath: resolveStoredFilePath(d?.signUrl),
  };
}

/** Consultation summary PDF for a mobile/legacy DoctorNote (the app's design). */
async function renderDoctorNotePdf(noteId: number, prn: number, patientName: string): Promise<{ buffer: Buffer; date: string } | null> {
  const n = await prisma.doctorNote.findUnique({ where: { id: noteId } });
  if (!n) return null;
  const doc = n.doctorId ? await prisma.doctor.findUnique({ where: { id: n.doctorId }, select: { name: true, departmentName: true } }) : null;
  const extras = await loadVisitExtras(n.prn, n.date, { id: n.doctorId, name: doc?.name });
  const buffer = await renderOpdNotePdf({
    patientName, prn, doctorName: doc?.name ?? '-', date: n.date,
    age: extras.appt?.age ?? null, gender: extras.appt?.gender ?? null, department: doc?.departmentName ?? extras.appt?.department ?? null,
    chiefComplaints: n.chiefComplaints, diagnosis: n.diagnosis,
    generalExamination: n.generalExamination, clinicalNotes: n.clinicalNotes, advice: n.advice,
    cvs: n.cvs, rs: n.rs, cns: n.cns, pa: n.pa,
    vitals: extras.apptVitals || null,
    template: parseTemplate(n.noteTemplateId, n.templatedValues),
    investigations: extras.investigations,
    medicines: extras.medicines,
    medicineRemarks: extras.medicineRemarks,
    ...(await doctorSignature(n.doctorId)),
  });
  return { buffer, date: n.date };
}

export class VisitSummaryError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/**
 * The patient's consultation summary for one appointment, in the mobile app's
 * design — used by the web's "Send on WhatsApp" and "Print" so all three match.
 *
 * Note source: the web OPD assessment saved for this appointment; otherwise the
 * DoctorNote for the same PRN + date (mobile app / legacy notes popup).
 * Throws VisitSummaryError with a reason the doctor can act on.
 */
export async function renderVisitSummaryForAppointment(appointmentId: number): Promise<{
  buffer: Buffer;
  fileName: string;
  appointment: { id: number; prnNumber: number; patientName: string; phoneNumber: string | null; date: string; doctorName: string };
  doctorName: string;
}> {
  const appt = await prisma.appointment.findUnique({
    where: { id: appointmentId },
    select: { id: true, prnNumber: true, patientName: true, phoneNumber: true, date: true, doctorName: true, doctorId: true, department: true, age: true, gender: true },
  });
  if (!appt) throw new VisitSummaryError(404, 'Appointment not found');
  if (!appt.prnNumber) throw new VisitSummaryError(400, 'This appointment has no PRN — capture it before sending the visit summary');
  const prn = appt.prnNumber;

  const patient = await prisma.patientDetails.findUnique({ where: { prn }, select: { name: true } });
  const patientName = nonBlank(patient?.name) ?? nonBlank(appt.patientName) ?? 'Patient';
  const fileName = `VisitSummary_${appt.date}.pdf`;
  const appointment = { ...appt, prnNumber: prn };

  const a = await prisma.oPDAssessment.findFirst({ where: { appointmentId: appt.id }, orderBy: { id: 'desc' } });
  if (a) {
    const doctorName = nonBlank(a.doctorName) ?? nonBlank(a.consultant) ?? nonBlank(appt.doctorName) ?? '-';
    const extras = await loadVisitExtras(prn, appt.date, { id: appt.doctorId, name: appt.doctorName });
    const assessmentVitals = vitalsLine({
      bp: nonBlank(a.bp), pulse: nonBlank(a.pulse) ?? nonBlank(a.hr), spo2: nonBlank(a.spo2),
      temp: nonBlank(a.temp), rr: nonBlank(a.rr), weight: nonBlank(a.weight),
    });
    // Diagnosis is stored as the first line of treatmentPlan (web form and mobile app).
    const plan = splitPlan(a.treatmentPlan);
    const buffer = await renderOpdNotePdf({
      patientName, prn, doctorName, date: appt.date,
      diagnosis: plan.diagnosis || null,
      age: nonBlank(a.age) ?? appt.age ?? null,
      gender: nonBlank(a.gender) ?? appt.gender ?? null,
      department: nonBlank(a.department) ?? appt.department ?? null,
      vitals: assessmentVitals || extras.apptVitals || null,
      template: parseTemplate(a.noteTemplateId, a.templatedValues),
      allergies: allergyPrintText(a.knownDrugAllergy, a.drugAllergyDetails, a.allergies),
      sections: [
        { label: 'History', value: a.history },
        { label: 'Examination', value: a.examination },
        { label: 'Investigation', value: a.investigation },
        { label: 'Treatment plan', value: plan.treatmentPlan },
      ],
      investigations: extras.investigations,
      medicines: extras.medicines,
      medicineRemarks: extras.medicineRemarks,
      vaccinations: vaccinationPrintRows(a.vaccinations),
      followUp: followUpPrintText(a.followUp, appt.date),
      ...(await doctorSignature(appt.doctorId, a.kmcNo)),
    });
    return { buffer, fileName, appointment, doctorName };
  }

  const note = await prisma.doctorNote.findFirst({ where: { prn, date: appt.date }, orderBy: { id: 'desc' } });
  if (note) {
    const built = await renderDoctorNotePdf(note.id, prn, patientName);
    if (built) {
      const doctor = note.doctorId ? await prisma.doctor.findUnique({ where: { id: note.doctorId }, select: { name: true } }) : null;
      return { buffer: built.buffer, fileName, appointment, doctorName: nonBlank(doctor?.name) ?? nonBlank(appt.doctorName) ?? '-' };
    }
  }
  throw new VisitSummaryError(409, 'Save the OPD note before sending or printing the visit summary.');
}
