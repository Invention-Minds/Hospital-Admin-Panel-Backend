/**
 * Patient-query check: sends one TEST query to each active doctor so they can
 * confirm, from the Queries module, that patient questions reach them and their
 * replies go out on WhatsApp.
 *
 *   npx ts-node --transpile-only scripts/query-check.ts --create --phone=91XXXXXXXXXX [--doctor=7] [--yes]
 *   npx ts-node --transpile-only scripts/query-check.ts --list [--find=test]
 *   npx ts-node --transpile-only scripts/query-check.ts --status
 *   npx ts-node --transpile-only scripts/query-check.ts --remove [--yes]
 *
 * --phone   WhatsApp number of the TEST patient (your own / an office phone,
 *           never a real patient). Doctors' replies are delivered there.
 *           Message the hospital bot "Hi" from it first: replies outside the
 *           24-hour WhatsApp window need GOBUZZ_REPLY_TEMPLATE_NAME.
 * --doctor  Only this doctor id (e.g. a dry run with one doctor).
 * --yes     Required on any database other than admin_panel (dev).
 *
 * Test queries are marked by a refNo starting "QT-" and PRN 0 (no real patient
 * record), so --status and --remove never touch real queries. Nothing is sent
 * to anyone by --create itself: doctors get the in-app notification, plus the
 * phone notification from the push cron if MOBILE_PUSH_ENABLED=true.
 */
import 'dotenv/config';
import prisma from '../src/service/prisma-client';

const PREFIX = 'QT-';
const TEST_PRN = 0;
const PATIENT = 'TEST — DocMinds query check';
const MESSAGE =
  'This is a test from the DocMinds team to check patient queries. ' +
  'Please reply "OK" to confirm you received it. No patient is involved.';

const arg = (name: string) => process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
const val = (name: string) => arg(name)?.split('=')[1];

function dbName(): string {
  return (process.env.DATABASE_URL || '').split('/').pop()?.split('?')[0] || '?';
}

function guard(): void {
  const db = dbName();
  console.log(`Database: ${db}`);
  if (db !== 'admin_panel' && !arg('yes')) {
    throw new Error(`This is not the dev database. Re-run with --yes to use ${db}.`);
  }
}

async function create(): Promise<void> {
  guard();
  const phone = (val('phone') || '').replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(phone)) throw new Error('Give the test WhatsApp number: --phone=91XXXXXXXXXX');
  const only = val('doctor') ? Number(val('doctor')) : null;
  const reviewer = Number(process.env.DEMO_REVIEWER_DOCTOR_ID || 0);

  const doctors = await prisma.doctor.findMany({
    where: {
      ...(only ? { id: only } : {}),
      isActive: { not: false },
      userId: { not: null },
      ...(reviewer && !only ? { NOT: { id: reviewer } } : {}),
    },
    select: { id: true, name: true, userId: true },
    orderBy: { name: 'asc' },
  });
  if (!doctors.length) throw new Error('No active doctors with an app login found.');

  const already = new Set(
    (
      await prisma.whatsappQuery.findMany({
        where: { refNo: { startsWith: PREFIX }, status: { not: 'closed' } },
        select: { doctorId: true },
      })
    ).map((q) => q.doctorId),
  );

  let made = 0;
  for (const d of doctors) {
    if (already.has(d.id)) {
      console.log(`skip  ${d.name} (#${d.id}): already has an open test query`);
      continue;
    }
    const q = await prisma.whatsappQuery.create({
      data: {
        refNo: `${PREFIX}${d.id}-${Date.now()}`,
        patientPhone: phone,
        prn: TEST_PRN,
        patientName: PATIENT,
        doctorId: d.id,
        doctorName: d.name ?? '',
        status: 'open',
        messages: { create: { direction: 'IN', body: MESSAGE, sender: PATIENT } },
      },
    });
    await prisma.notification.create({
      data: {
        type: 'whatsapp_query',
        title: 'New WhatsApp patient query',
        message: `${PATIENT}: "${MESSAGE.slice(0, 140)}"`,
        status: 'unread',
        userId: d.userId ?? undefined,
        entityId: q.id,
        entityType: 'WhatsappQuery',
        targetRole: 'doctor',
      },
    });
    made++;
    console.log(`sent  ${d.name} (#${d.id}) → query ${q.id}`);
  }
  console.log(`\nCreated ${made} test quer${made === 1 ? 'y' : 'ies'} for ${doctors.length} doctor(s). Replies go to WhatsApp ${phone}.`);
}

async function list(): Promise<void> {
  console.log(`Database: ${dbName()}`);
  const find = val('find');
  const doctors = await prisma.doctor.findMany({
    where: { isActive: { not: false }, userId: { not: null }, ...(find ? { name: { contains: find } } : {}) },
    select: { id: true, name: true, user: { select: { username: true } } },
    orderBy: { name: 'asc' },
  });
  for (const d of doctors) console.log(`#${d.id}  ${d.name}  (login: ${d.user?.username ?? '-'})`);
  console.log(`\n${doctors.length} active doctor(s) with an app login.`);
}

async function status(): Promise<void> {
  console.log(`Database: ${dbName()}`);
  const rows = await prisma.whatsappQuery.findMany({
    where: { refNo: { startsWith: PREFIX } },
    select: {
      id: true,
      doctorId: true,
      doctorName: true,
      status: true,
      created_at: true,
      messages: { where: { direction: 'OUT' }, orderBy: { created_at: 'asc' }, select: { body: true, created_at: true } },
    },
    orderBy: { doctorName: 'asc' },
  });
  if (!rows.length) return console.log('No test queries found.');
  const fmt = (d: Date) => d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
  let replied = 0;
  for (const r of rows) {
    const first = r.messages[0];
    if (first) replied++;
    console.log(
      first
        ? `REPLIED  ${r.doctorName} (#${r.doctorId}) at ${fmt(first.created_at)}: "${first.body.slice(0, 60)}"`
        : `NOT YET  ${r.doctorName} (#${r.doctorId}), sent ${fmt(r.created_at)}`,
    );
  }
  console.log(`\n${replied} of ${rows.length} doctors replied.`);
}

async function remove(): Promise<void> {
  guard();
  const rows = await prisma.whatsappQuery.findMany({ where: { refNo: { startsWith: PREFIX } }, select: { id: true } });
  const ids = rows.map((r) => r.id);
  if (!ids.length) return console.log('No test queries to remove.');
  const n = await prisma.notification.deleteMany({ where: { entityType: 'WhatsappQuery', entityId: { in: ids } } });
  const q = await prisma.whatsappQuery.deleteMany({ where: { id: { in: ids } } }); // messages cascade
  console.log(`Removed ${q.count} test queries and ${n.count} notifications.`);
}

(async () => {
  try {
    if (arg('list')) await list();
    else if (arg('create')) await create();
    else if (arg('status')) await status();
    else if (arg('remove')) await remove();
    else console.log('Use --list, --create --phone=91XXXXXXXXXX, --status or --remove. See the top of this file.');
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
})();
