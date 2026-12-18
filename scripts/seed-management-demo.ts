/**
 * Demo data for the management dashboard (mobile app) on the DEV database only.
 *
 *   npx ts-node scripts/seed-management-demo.ts           # add (replaces an earlier seed)
 *   npx ts-node scripts/seed-management-demo.ts --remove  # take it all out again
 *
 * Adds, all fictional and tagged so --remove finds exactly these rows:
 *   - OPD visits for today and the 29 days before (Appointment.requestVia = 'DEMO_MGMT'),
 *     spread over a few doctors — never the app-store reviewer doctor —
 *     new / follow-up / revisit patients, with no fees (billing is in the HMIS);
 *   - patient feedback answers (FeedbackSurvey.token 'demo-mgmt-…');
 *   - a few ER cases, one of them LAMA (Emergency.prn 'DEMO-MGMT-ER-…');
 *   - completed OT cases today, if the database has an OT room (OtSchedule.prn 'DEMO-MGMT');
 * then recomputes the revenue rollup for those days, so money an older version of
 * this script added is taken out again.
 *
 * Nobody is messaged: every visit is 'completed' (reminder jobs only look at
 * pending / confirmed visits), has no PRN and a dummy phone number, and every
 * visit from the last two days already has its feedback answer (the feedback
 * job skips those). Refuses to run on any database other than admin_panel.
 */
import 'dotenv/config';
import moment from 'moment-timezone';
import type { Prisma } from '@prisma/client';
import prisma from '../src/service/prisma-client';
import { runRollup } from '../src/api/revenue/revenue.controller';

const DEV_DB = 'admin_panel';
const TAG = 'DEMO_MGMT';
const SURVEY_PREFIX = 'demo-mgmt-';
const ER_PREFIX = 'DEMO-MGMT-ER-';
const OT_TAG = 'DEMO-MGMT';
const TZ = 'Asia/Kolkata';
const DAYS = 30;
const DUMMY_PHONE = '0000000000';

const FIRST = ['Asha', 'Ravi', 'Meena', 'Kiran', 'Farah', 'Joseph', 'Lakshmi', 'Arun', 'Divya', 'Suresh', 'Neha', 'Imran', 'Kavya', 'Manoj', 'Priya', 'Gopal', 'Sana', 'Vinay', 'Rekha', 'Anil'];
const LAST = ['Rao', 'Kumar', 'Shetty', 'Nair', 'Khan', 'Thomas', 'Iyer', 'Gowda', 'Menon', 'Reddy', 'Pinto', 'Hegde'];

/** Small deterministic random, so the same day always gets the same numbers. */
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

async function remove(): Promise<string[]> {
  const appts = await prisma.appointment.findMany({ where: { requestVia: TAG }, select: { id: true, date: true } });
  const dates = [...new Set(appts.map((a) => a.date))];
  const surveys = await prisma.feedbackSurvey.deleteMany({ where: { token: { startsWith: SURVEY_PREFIX } } });
  const ers = await prisma.emergency.findMany({ where: { prn: { startsWith: ER_PREFIX } }, select: { id: true } });
  const lamas = await prisma.lamaRecord.deleteMany({ where: { emergencyId: { in: ers.map((e) => e.id) } } });
  const er = await prisma.emergency.deleteMany({ where: { id: { in: ers.map((e) => e.id) } } });
  const ot = await prisma.otSchedule.deleteMany({ where: { prn: OT_TAG } });
  const visits = await prisma.appointment.deleteMany({ where: { requestVia: TAG } });
  console.log(`Removed: ${visits.count} visits · ${surveys.count} feedback answers · ${er.count} ER cases (${lamas.count} LAMA) · ${ot.count} OT cases`);
  return dates;
}

async function seed(): Promise<string[]> {
  const doctors = await prisma.doctor.findMany({
    where: { id: { not: Number(process.env.DEMO_REVIEWER_DOCTOR_ID || 104) }, departmentName: { not: '' } },
    select: { id: true, name: true, departmentName: true },
    orderBy: { id: 'asc' },
    take: 6,
  });
  if (!doctors.length) throw new Error('No doctors with a department to put the visits under.');

  const now = moment().tz(TZ);
  const today = now.format('YYYY-MM-DD');
  const dates: string[] = [];
  const visits: Prisma.AppointmentCreateManyInput[] = [];
  const answers: (number | null)[] = [];

  for (let back = DAYS - 1; back >= 0; back--) {
    const day = now.clone().subtract(back, 'days');
    const date = day.format('YYYY-MM-DD');
    dates.push(date);
    const r = rng(Number(day.format('YYYYMMDD')));
    const weekend = day.day() === 0;
    // Today: only the visits finished so far (from 9:00), so "today" grows during the day.
    const hoursSoFar = back === 0 ? Math.max(0, Math.min(10, now.hours() - 9 + now.minutes() / 60)) : 10;
    const count = Math.round((weekend ? 8 + r() * 6 : 18 + r() * 16) * (hoursSoFar / 10));

    for (let i = 0; i < count; i++) {
      const doc = doctors[Math.floor(r() * doctors.length)];
      const kind = r();
      const isNew = kind < 0.45;
      const isFollowUp = !isNew && kind < 0.7;
      const slot = day.clone().hours(9).minutes(0).add(Math.floor((i / Math.max(1, count)) * hoursSoFar * 60), 'minutes');
      const ended = slot.clone().add(10 + Math.floor(r() * 15), 'minutes').toDate();
      visits.push({
        patientName: `${FIRST[Math.floor(r() * FIRST.length)]} ${LAST[Math.floor(r() * LAST.length)]} (demo)`,
        phoneNumber: DUMMY_PHONE,
        email: '',
        doctorId: doc.id,
        doctorName: doc.name,
        department: doc.departmentName!,
        date,
        time: slot.format('hh:mm A'),
        requestVia: TAG,
        status: 'completed',
        checkedIn: true,
        checkedOut: true,
        endConsultation: true,
        endConsultationTime: ended,
        checkedOutTime: ended,
        patientType: isNew ? 'New' : 'Old',
        isfollowup: isFollowUp,
      });
      // Feedback: every visit of the last two days (so the feedback job never picks one up), ~30% before that.
      answers.push(back <= 1 || r() < 0.3 ? (r() < 0.62 ? 9 + Math.round(r()) : r() < 0.7 ? 7 + Math.round(r()) : Math.floor(r() * 7)) : null);
    }
  }

  // Bulk insert (one round trip per batch), then pair each new visit with its answer in insert order.
  for (let i = 0; i < visits.length; i += 500) await prisma.appointment.createMany({ data: visits.slice(i, i + 500) });
  const created = await prisma.appointment.findMany({
    where: { requestVia: TAG },
    orderBy: { id: 'asc' },
    select: { id: true, endConsultationTime: true, doctorId: true, doctorName: true, department: true },
  });
  if (created.length !== visits.length) throw new Error(`Expected ${visits.length} demo visits, found ${created.length}`);
  const surveys = created.flatMap((a, i) => {
    const score = answers[i];
    if (score == null) return [];
    return [{
      token: `${SURVEY_PREFIX}${a.id}-${i}`,
      template: 'opd-post-visit',
      patientName: 'Demo patient',
      appointmentId: a.id,
      encounterDate: a.endConsultationTime,
      respondedAt: moment(a.endConsultationTime).add(3, 'hours').toDate(),
      respondedChannel: 'manual',
      npsScore: score,
      status: 'completed',
      department: a.department,
      doctorId: a.doctorId,
      doctorName: a.doctorName,
    }];
  });
  for (let i = 0; i < surveys.length; i += 500) await prisma.feedbackSurvey.createMany({ data: surveys.slice(i, i + 500) });
  const visitCount = visits.length;
  const surveyCount = surveys.length;

  // ER: three open cases today (one red), one LAMA earlier today.
  const stamp = Date.now().toString(36).toUpperCase();
  const erRows = [
    { triageCategory: 'red', status: 'stabilized', presentingComplaint: 'Chest pain (demo)' },
    { triageCategory: 'yellow', status: 'arrived', presentingComplaint: 'Fall, wrist pain (demo)' },
    { triageCategory: 'green', status: 'arrived', presentingComplaint: 'Fever (demo)' },
    { triageCategory: 'yellow', status: 'LAMA', presentingComplaint: 'Abdominal pain (demo)' },
  ];
  let erCount = 0;
  for (const [i, e] of erRows.entries()) {
    const created = now.clone().subtract(1 + i * 2, 'hours').toDate();
    const row = await prisma.emergency.create({
      data: { prn: `${ER_PREFIX}${stamp}-${i + 1}`, patientName: `Demo ER patient ${i + 1}`, abcdeAssessment: 'Demo data', createdAt: created, ...e },
      select: { id: true },
    });
    erCount++;
    if (e.status === 'LAMA') {
      await prisma.lamaRecord.create({
        data: { emergencyId: row.id, lamaTime: now.clone().subtract(2, 'hours').toDate(), doctorAdvice: 'Admission advised (demo)', riskExplained: true, reasonForLama: 'Family preference (demo)', createdAt: now.clone().subtract(2, 'hours').toDate() },
      });
    }
  }

  // OT: three finished cases today, if there is a room.
  const room = await prisma.otRoom.findFirst({ select: { id: true } });
  let otCount = 0;
  if (room) {
    const day = now.clone().startOf('day');
    for (const [i, name] of ['Laparoscopic cholecystectomy (demo)', 'Knee arthroscopy (demo)', 'Hernia repair (demo)'].entries()) {
      const start = day.clone().hours(8 + i * 2);
      await prisma.otSchedule.create({
        data: {
          otRoomId: room.id,
          prn: OT_TAG,
          patientName: `Demo OT patient ${i + 1}`,
          date: day.toDate(),
          plannedStart: start.toDate(),
          plannedEnd: start.clone().add(90, 'minutes').toDate(),
          actualStart: start.clone().add(10, 'minutes').toDate(),
          actualEnd: start.clone().add(85, 'minutes').toDate(),
          procedureName: name,
          status: 'COMPLETED',
        },
      });
      otCount++;
    }
  }

  console.log(`Added: ${visitCount} visits over ${DAYS} days (${doctors.length} doctors) · ${surveyCount} feedback answers · ${erCount} ER cases (1 LAMA) · ${otCount} OT cases${room ? '' : ' (no OT room on this database)'}`);
  console.log(`Today (${today}) is seeded up to ${now.format('HH:mm')}. Re-run later in the day for more of today's visits.`);
  return dates;
}

async function main() {
  const db = (process.env.DATABASE_URL ?? '').split('/').pop()?.split('?')[0];
  console.log(`Database: ${db}`);
  if (db !== DEV_DB) throw new Error(`Refusing to run: database is "${db}", not the dev database "${DEV_DB}".`);

  const removing = process.argv.includes('--remove');
  const removedDates = await remove();
  const seededDates = removing ? [] : await seed();
  // Recompute the revenue rollup for every day touched (the nightly job's own
  // function): older runs of this script gave visits fees; this takes them out.
  const dates = [...new Set([...removedDates, ...seededDates])].sort();
  for (const d of dates) await runRollup(d, 'manual');
  console.log(`Revenue rollup recomputed for ${dates.length} day(s).`);
}

main()
  .catch((e) => {
    console.error((e as Error).message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
