/**
 * Demo data for "medicine a doctor told the nurse to give" + doctor approvals,
 * on the DEV database only.
 *
 *   npx ts-node scripts/seed-nurse-orders-demo.ts           # add (replaces an earlier seed)
 *   npx ts-node scripts/seed-nurse-orders-demo.ts --remove  # take it all out again
 *
 * Adds, all fictional and tagged so --remove finds exactly these rows:
 *   - 3 open ER cases from the last few hours (Emergency.prn 'DEMO-NMO-ER-…');
 *   - IPD: medicines nurse.test entered for Dr. Keerthu on Block 1 patients
 *     (IpdPrescription + NurseMedOrder, instructions end with '[demo]') —
 *     two waiting, one over 24 h, one already approved;
 *   - ER: medicines the ER nurse entered for the Emergency Doctor — two waiting.
 *
 * Writes rows directly: no pharmacy notification, HMIS push or WhatsApp.
 * Never uses the app-store reviewer doctor (104). Refuses any database but admin_panel.
 */
import 'dotenv/config';
import prisma from '../src/service/prisma-client';

const DEV_DB = 'admin_panel';
const ER_PREFIX = 'DEMO-NMO-ER-';
const MARK = '[demo]';
const WARD_NURSE = 'nurse.test';
const ER_NURSE = 'Emergency Nurse_subadmin@rashtrotthana';
const IPD_DOCTOR_ID = 7; // Dr. Keerthu
const ER_DOCTOR_ID = 103; // Emergency Doctor
const WARD_ID = '908972ef-dc05-45db-8d96-ddfd71e71e08'; // Block 1 — General Ward
const REVIEWER_DOCTOR_ID = 104;
const H = 3600_000;

async function remove() {
  const orders = await prisma.nurseMedOrder.findMany({ where: { instructions: { endsWith: MARK } }, select: { id: true, ipdPrescriptionId: true } });
  const rxIds = orders.map((o) => o.ipdPrescriptionId).filter((x): x is string => !!x);
  const o = await prisma.nurseMedOrder.deleteMany({ where: { id: { in: orders.map((x) => x.id) } } });
  const rx = await prisma.ipdPrescription.deleteMany({ where: { id: { in: rxIds } } });
  const er = await prisma.emergency.deleteMany({ where: { prn: { startsWith: ER_PREFIX } } }); // treatments cascade
  console.log(`Removed ${o.count} nurse entries, ${rx.count} IPD prescriptions, ${er.count} ER cases.`);
}

async function main() {
  const db = (process.env.DATABASE_URL || '').split('/').pop()?.split('?')[0];
  if (db !== DEV_DB) throw new Error(`Refusing: database is ${db}, not ${DEV_DB}.`);
  await remove();
  if (process.argv.includes('--remove')) return;

  const wardNurse = await prisma.user.findFirst({ where: { username: WARD_NURSE }, select: { id: true, username: true } });
  const erNurse = await prisma.user.findFirst({ where: { username: ER_NURSE }, select: { id: true, username: true } });
  const ipdDoc = await prisma.doctor.findUnique({ where: { id: IPD_DOCTOR_ID }, select: { id: true, name: true } });
  const erDoc = await prisma.doctor.findUnique({ where: { id: ER_DOCTOR_ID }, select: { id: true, name: true } });
  if (!wardNurse || !erNurse || !ipdDoc || !erDoc) throw new Error('A test account is missing (nurse.test, ER nurse, doctor 7 or 103).');
  if ([ipdDoc.id, erDoc.id].includes(REVIEWER_DOCTOR_ID)) throw new Error('Never use the reviewer doctor.');

  // IPD — Block 1 patients
  const adms = await prisma.ipdAdmission.findMany({ where: { status: 'ADMITTED', wardId: WARD_ID }, select: { id: true, prn: true }, orderBy: { admissionNo: 'asc' }, take: 4 });
  if (adms.length < 3) throw new Error('Not enough admitted patients in Block 1.');
  const names = new Map(
    (await prisma.patient.findMany({ where: { prn: { in: adms.map((a) => Number(a.prn)).filter((n) => Number.isFinite(n)) } }, select: { prn: true, name: true } })).map((p: any) => [String(p.prn), p.name]),
  );
  const ipd = [
    { a: adms[0], drug: 'Paracetamol', dose: '650 mg', route: 'oral', freq: 'TDS', dur: '3 days', ago: 1, status: 'pending' },
    { a: adms[1], drug: 'Ondansetron', dose: '4 mg', route: 'iv', freq: 'SOS', dur: '1 day', ago: 3, status: 'pending' },
    { a: adms[2], drug: 'Pantoprazole', dose: '40 mg', route: 'iv', freq: 'OD', dur: '5 days', ago: 30, status: 'pending' }, // over 24 h
    { a: adms[0], drug: 'Ceftriaxone', dose: '1 g', route: 'iv', freq: 'BD', dur: '5 days', ago: 20, status: 'approved' },
  ];
  for (const m of ipd) {
    const at = new Date(Date.now() - m.ago * H);
    const rx = await prisma.ipdPrescription.create({
      data: { admissionId: m.a.id, prescribedBy: ipdDoc.name, prescribedDate: at, genericName: m.drug, dose: m.dose, frequency: m.freq, duration: m.dur, route: m.route, quantity: 1, adminStatus: 'pending', instructions: `Entered by nurse for the doctor ${MARK}` },
      select: { id: true },
    });
    await prisma.nurseMedOrder.create({
      data: {
        setting: 'ipd', admissionId: m.a.id, ipdPrescriptionId: rx.id,
        patientLabel: [names.get(m.a.prn ?? ''), m.a.prn ? `PRN ${m.a.prn}` : null].filter(Boolean).join(' · '),
        doctorId: ipdDoc.id, doctorName: ipdDoc.name, enteredById: wardNurse.id, enteredBy: wardNurse.username, enteredAt: at,
        drug: m.drug, dose: m.dose, route: m.route, frequency: m.freq, duration: m.dur, instructions: `Doctor said on the round ${MARK}`,
        status: m.status,
        ...(m.status === 'approved' ? { decidedAt: new Date(at.getTime() + 2 * H), decidedById: ipdDoc.id, decidedBy: ipdDoc.name } : {}),
      },
    });
  }

  // ER — three open cases, two medicines waiting for the Emergency Doctor
  const stamp = Date.now().toString(36).toUpperCase();
  const cases = [
    { patientName: 'Demo ER — Ramesh K', age: 54, gender: 'Male', triageCategory: 'red', status: 'stabilized', presentingComplaint: 'Chest pain, sweating (demo)', vitalsBP: '150/94', vitalsHR: 108, vitalsSpO2: 95, ago: 1 },
    { patientName: 'Demo ER — Sunita P', age: 31, gender: 'Female', triageCategory: 'yellow', status: 'arrived', presentingComplaint: 'Vomiting since morning (demo)', vitalsBP: '110/70', vitalsHR: 96, vitalsSpO2: 98, ago: 2 },
    { patientName: 'Demo ER — Arjun M', age: 9, gender: 'Male', triageCategory: 'green', status: 'arrived', presentingComplaint: 'Fall, forearm pain (demo)', vitalsBP: null, vitalsHR: 92, vitalsSpO2: 99, ago: 3 },
  ];
  const ids: number[] = [];
  for (const [i, c] of cases.entries()) {
    const { ago, ...rest } = c;
    const row = await prisma.emergency.create({ data: { prn: `${ER_PREFIX}${stamp}-${i + 1}`, abcdeAssessment: 'Demo data', createdAt: new Date(Date.now() - ago * H), ...rest }, select: { id: true, prn: true, patientName: true } });
    ids.push(row.id);
    if (i < 2) {
      const med = i === 0 ? { drug: 'Aspirin', dose: '325 mg', route: 'oral', freq: 'Stat' } : { drug: 'Ondansetron', dose: '4 mg', route: 'iv', freq: 'Stat' };
      const at = new Date(Date.now() - (ago - 0.5) * H);
      const t = await prisma.emergencyTreatment.create({
        data: { emergencyId: row.id, drug: med.drug, dose: med.dose, route: med.route, frequency: med.freq, givenAt: at, givenBy: erNurse.username, signedBy: null, createdBy: erNurse.username, createdAt: at },
        select: { id: true },
      });
      await prisma.nurseMedOrder.create({
        data: {
          setting: 'er', emergencyId: row.id, emergencyTreatmentId: t.id, patientLabel: `${row.patientName} · ER ${row.prn}`,
          doctorId: erDoc.id, doctorName: erDoc.name, enteredById: erNurse.id, enteredBy: erNurse.username, enteredAt: at,
          drug: med.drug, dose: med.dose, route: med.route, frequency: med.freq, instructions: `Doctor said in ER ${MARK}`, status: 'pending',
        },
      });
    }
  }
  console.log(`Added: 4 IPD entries for ${ipdDoc.name} (2 waiting, 1 over 24 h, 1 approved), 3 ER cases (${ids.join(', ')}), 2 ER entries waiting for ${erDoc.name}.`);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
