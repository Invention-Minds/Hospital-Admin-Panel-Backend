import type { Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import prisma from '../../service/prisma-client';
import { syncAllDoctors, createManualCase, GRACE_DAYS } from '../../service/research-case-sync';
import { buildCaseTimeline, draftResearchCase, SECTION_KEYS, OUTCOMES } from '../../service/research-case-ai';

/**
 * Research case studies API.
 *
 * Cases are built from EVERY doctor's visits (see research-case-sync).
 *
 *   Research doctor  (Doctor.isResearchDoctor)  — every case, all departments and
 *                                                  statuses; edits, AI-drafts, finalises.
 *   Research committee (User.isResearchCommittee, or subAdminType 'Research Committee',
 *                       or super_admin)          — every FINAL case, read-only, export.
 *   Admin (super_admin / admin)                  — manages who is a research doctor / committee member.
 */

export const RESEARCH_COMMITTEE = 'Research Committee';

interface Actor {
  userId: number;
  role: string;
  username: string;
  doctorId: number | null;
  isResearchDoctor: boolean;
  isCommittee: boolean;
  isAdmin: boolean;
}

async function getActor(req: Request): Promise<Actor | null> {
  const userId = Number(req.user?.id);
  if (!Number.isInteger(userId) || userId <= 0) return null;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, role: true, username: true, subAdminType: true, isResearchCommittee: true },
  });
  if (!user) return null;
  const doctor = await prisma.doctor.findFirst({ where: { userId }, select: { id: true, isResearchDoctor: true } });
  const role = String(user.role);
  return {
    userId,
    role,
    username: user.username,
    doctorId: doctor?.id ?? null,
    isResearchDoctor: !!doctor?.isResearchDoctor,
    isCommittee: user.isResearchCommittee || user.subAdminType === RESEARCH_COMMITTEE || role === 'super_admin',
    isAdmin: role === 'super_admin' || role === 'admin',
  };
}

const fail = (res: Response, e: unknown, what: string) => {
  const status = (e as any)?.status;
  if (status) { res.status(status).json({ error: (e as Error).message }); return; }
  console.error(`[research-case] ${what}:`, e);
  res.status(500).json({ error: `Failed to ${what}` });
};

const parseJson = <T>(s: string | null | undefined, fallback: T): T => {
  if (!s) return fallback;
  try { return JSON.parse(s) as T; } catch { return fallback; }
};

/**
 * Hospital-wide sync, triggered from the dashboard. Background at most every
 * 10 min; the Refresh button waits for it (at most once a minute). One run at a time.
 */
let lastSync = 0;
let syncing: Promise<unknown> | null = null;
async function maybeSync(force = false) {
  const age = Date.now() - lastSync;
  if (syncing) { if (force) await syncing; return; }
  if (age < (force ? 60_000 : 10 * 60_000)) return;
  lastSync = Date.now();
  syncing = syncAllDoctors()
    .catch((e) => console.error('[research-case] sync:', e?.message))
    .finally(() => { syncing = null; });
  if (force) await syncing;
}

function listView(c: any, actor: Actor) {
  // The PRN is shown only to the treating doctor; everyone else sees a de-identified case.
  const isAuthor = actor.doctorId === c.doctorId;
  return {
    id: c.id,
    doctorId: c.doctorId,
    doctorName: c._doctorName ?? null,
    department: c.department,
    patientKey: isAuthor ? c.patientKey : undefined, // only the treating doctor sees the PRN
    ageBand: c.ageBand,
    gender: c.gender,
    status: c.status,
    outcome: c.outcome,
    closeReason: c.closeReason,
    startedAt: c.startedAt,
    lastVisitAt: c.lastVisitAt,
    nextDueAt: c.nextDueAt,
    closedAt: c.closedAt,
    visitCount: c.visitCount,
    title: c.title,
    diagnosisText: c.diagnosisText,
    icdCodes: parseJson(c.icdCodes, [] as { code: string; description: string }[]),
    aiStatus: c.aiStatus,
    finalizedAt: c.finalizedAt,
    updatedAt: c.updatedAt,
  };
}

async function withDoctorNames(rows: any[]) {
  const ids = Array.from(new Set(rows.map((r) => r.doctorId)));
  const docs = ids.length ? await prisma.doctor.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }) : [];
  const m = new Map(docs.map((d) => [d.id, d.name]));
  return rows.map((r) => ({ ...r, _doctorName: m.get(r.doctorId) ?? null }));
}

/** GET /me — what this user can do in the module. */
export const getMe = async (req: Request, res: Response) => {
  try {
    const a = await getActor(req);
    if (!a) { res.status(401).json({ error: 'Authentication required' }); return; }
    res.json({ isResearchDoctor: a.isResearchDoctor, isCommittee: a.isCommittee, isAdmin: a.isAdmin, doctorId: a.doctorId, graceDays: GRACE_DAYS });
  } catch (e) { fail(res, e, 'load access'); }
};

/** GET /dashboard — research doctor's counts + cases needing review. */
export const getDashboard = async (req: Request, res: Response) => {
  try {
    const a = await getActor(req);
    if (!a?.isResearchDoctor) { res.status(403).json({ error: 'Case studies are enabled only for research doctors' }); return; }
    await maybeSync(req.query.refresh === '1');

    const where: Prisma.ResearchCaseWhereInput = {};
    const [byStatus, ready, ongoing, finals] = await Promise.all([
      prisma.researchCase.groupBy({ by: ['status'], where, _count: { _all: true } }),
      prisma.researchCase.findMany({ where: { ...where, status: 'READY' }, orderBy: { closedAt: 'desc' }, take: 8 }).then(withDoctorNames),
      prisma.researchCase.findMany({ where: { ...where, status: 'ONGOING' }, orderBy: { nextDueAt: 'asc' }, take: 8 }).then(withDoctorNames),
      prisma.researchCase.findMany({ where: { ...where, status: 'FINAL' }, select: { icdCodes: true } }),
    ]);
    const counts = Object.fromEntries(byStatus.map((s) => [s.status, s._count._all]));

    const icdTally = new Map<string, { code: string; description: string; count: number }>();
    for (const f of finals) {
      for (const c of parseJson(f.icdCodes, [] as { code: string; description: string }[])) {
        const t = icdTally.get(c.code) ?? { code: c.code, description: c.description, count: 0 };
        t.count++;
        icdTally.set(c.code, t);
      }
    }

    res.json({
      counts: { ongoing: counts.ONGOING ?? 0, ready: counts.READY ?? 0, final: counts.FINAL ?? 0, dismissed: counts.DISMISSED ?? 0 },
      ready: ready.map((c) => listView(c, a)),
      ongoing: ongoing.map((c) => listView(c, a)),
      byIcd: Array.from(icdTally.values()).sort((x, y) => y.count - x.count).slice(0, 10),
      graceDays: GRACE_DAYS,
    });
  } catch (e) { fail(res, e, 'load case study dashboard'); }
};

/**
 * GET /cases?scope=research|committee&status=&outcome=&icd=&q=&department=&doctorId=&from=&to=&page=&pageSize=&full=1
 * research = every case (research doctors); committee = FINAL only. full=1 adds sections (export).
 */
export const listCases = async (req: Request, res: Response) => {
  try {
    const a = await getActor(req);
    if (!a) { res.status(401).json({ error: 'Authentication required' }); return; }
    const scope = req.query.scope === 'committee' ? 'committee' : 'mine';

    const where: Prisma.ResearchCaseWhereInput = {};
    if (scope === 'committee') {
      if (!a.isCommittee) { res.status(403).json({ error: 'Research committee access required' }); return; }
      where.status = 'FINAL';
    } else {
      if (!a.isResearchDoctor) { res.status(403).json({ error: 'Case studies are enabled only for research doctors' }); return; }
      const st = String(req.query.status ?? '');
      if (st) where.status = st;
    }
    if (req.query.doctorId) where.doctorId = Number(req.query.doctorId);
    if (req.query.outcome) where.outcome = String(req.query.outcome);
    if (req.query.department) where.department = { contains: String(req.query.department) };
    if (req.query.icd) where.icdCodes = { contains: `"${String(req.query.icd).toUpperCase()}` };
    const q = String(req.query.q ?? '').trim();
    if (q) where.OR = [{ title: { contains: q } }, { diagnosisText: { contains: q } }, { icdCodes: { contains: q } }];
    const from = req.query.from ? new Date(String(req.query.from)) : null;
    const to = req.query.to ? new Date(String(req.query.to)) : null;
    if (from && !isNaN(+from)) where.startedAt = { ...(where.startedAt as object), gte: from };
    if (to && !isNaN(+to)) where.startedAt = { ...(where.startedAt as object), lte: new Date(to.getTime() + 86399999) };

    const full = req.query.full === '1';
    const pageSize = Math.min(full ? 2000 : 100, Math.max(1, Number(req.query.pageSize) || 25));
    const page = Math.max(1, Number(req.query.page) || 1);
    const [total, rows] = await Promise.all([
      prisma.researchCase.count({ where }),
      prisma.researchCase.findMany({
        where,
        orderBy: scope === 'committee' ? { finalizedAt: 'desc' } : req.query.status === 'ONGOING' ? { nextDueAt: 'asc' } : { updatedAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);
    const named = await withDoctorNames(rows);
    res.json({
      total, page, pageSize,
      items: named.map((c) => ({ ...listView(c, a), ...(full ? { sections: parseJson(c.sections, {}) } : {}) })),
    });
  } catch (e) { fail(res, e, 'list case studies'); }
};

async function loadForActor(req: Request, res: Response, write = false) {
  const a = await getActor(req);
  if (!a) { res.status(401).json({ error: 'Authentication required' }); return null; }
  const c = await prisma.researchCase.findUnique({ where: { id: String(req.params.id) } });
  if (!c) { res.status(404).json({ error: 'Case study not found' }); return null; }
  const canEdit = a.isResearchDoctor;
  const canRead = canEdit || (a.isCommittee && c.status === 'FINAL');
  if (!canRead || (write && !canEdit)) { res.status(403).json({ error: 'You do not have access to this case study' }); return null; }
  return { a, c, canEdit };
}

/** GET /cases/:id — case + de-identified timeline. */
export const getCase = async (req: Request, res: Response) => {
  try {
    const r = await loadForActor(req, res);
    if (!r) return;
    const { timeline } = await buildCaseTimeline(r.c.id);
    const [named] = await withDoctorNames([r.c]);
    const people = [r.c.finalizedById, r.c.updatedById].filter((x): x is number => x != null);
    const users = people.length ? await prisma.user.findMany({ where: { id: { in: people } }, select: { id: true, username: true, fullName: true } }) : [];
    const nameOf = (id: number | null) => { const u = users.find((x) => x.id === id); return u ? u.fullName || u.username : null; };
    res.json({
      ...listView(named, r.a),
      canEdit: r.canEdit,
      finalizedBy: nameOf(r.c.finalizedById),
      lastEditedBy: nameOf(r.c.updatedById),
      sections: parseJson(r.c.sections, {}),
      icdSuggestions: parseJson(r.c.icdSuggestions, []),
      aiDraftedAt: r.c.aiDraftedAt,
      aiModel: r.c.aiModel,
      aiError: r.canEdit ? r.c.aiError : undefined,
      timeline,
      sectionKeys: SECTION_KEYS,
      outcomes: OUTCOMES,
    });
  } catch (e) { fail(res, e, 'load case study'); }
};

/** PUT /cases/:id — { title?, sections?, icdCodes?, outcome? } (author, not FINAL). */
export const updateCase = async (req: Request, res: Response) => {
  try {
    const r = await loadForActor(req, res, true);
    if (!r) return;
    if (r.c.status === 'FINAL') { res.status(409).json({ error: 'Reopen the case study to edit it' }); return; }
    const b = req.body ?? {};
    const data: Prisma.ResearchCaseUpdateInput = { updatedById: r.a.userId };
    if (typeof b.title === 'string') data.title = b.title.slice(0, 300);
    if (b.sections && typeof b.sections === 'object') {
      const cur = parseJson<Record<string, string>>(r.c.sections, {});
      for (const k of SECTION_KEYS) if (typeof b.sections[k] === 'string') cur[k] = b.sections[k];
      data.sections = JSON.stringify(cur);
    }
    if (Array.isArray(b.icdCodes)) {
      const codes = b.icdCodes
        .filter((x: any) => x && typeof x.code === 'string')
        .slice(0, 12)
        .map((x: any) => ({ code: x.code.trim().toUpperCase().slice(0, 20), description: String(x.description ?? '').slice(0, 300) }));
      data.icdCodes = JSON.stringify(codes);
    }
    if (typeof b.outcome === 'string' && (OUTCOMES as readonly string[]).includes(b.outcome)) data.outcome = b.outcome;
    await prisma.researchCase.update({ where: { id: r.c.id }, data });
    res.json({ ok: true });
  } catch (e) { fail(res, e, 'save case study'); }
};

/**
 * POST /cases/:id/generate { overwrite? } — "Generate now": closes an ONGOING
 * case (MANUAL) and drafts with AI immediately.
 */
export const generateCase = async (req: Request, res: Response) => {
  try {
    const r = await loadForActor(req, res, true);
    if (!r) return;
    if (r.c.status === 'FINAL') { res.status(409).json({ error: 'Reopen the case study to redraft it' }); return; }
    if (r.c.status === 'ONGOING') {
      await prisma.researchCase.update({
        where: { id: r.c.id },
        data: { status: 'READY', closeReason: 'MANUAL', closedAt: new Date(), nextDueAt: null },
      });
    }
    await draftResearchCase(r.c.id, { overwrite: !!req.body?.overwrite });
    const after = await prisma.researchCase.findUnique({ where: { id: r.c.id }, select: { aiStatus: true, aiError: true } });
    if (after?.aiStatus === 'FAILED') { res.status(502).json({ error: 'AI draft failed — try again', detail: after.aiError }); return; }
    res.json({ ok: true });
  } catch (e) { fail(res, e, 'generate case study'); }
};

const transition = (to: 'FINAL' | 'DISMISSED' | 'READY') => async (req: Request, res: Response) => {
  try {
    const r = await loadForActor(req, res, true);
    if (!r) return;
    const s = r.c.status;
    let data: Prisma.ResearchCaseUpdateInput;
    if (to === 'FINAL') {
      if (s !== 'READY') { res.status(409).json({ error: 'Only a ready case study can be finalised' }); return; }
      const codes = parseJson<unknown[]>(r.c.icdCodes, []);
      if (!codes.length) { res.status(400).json({ error: 'Add at least one ICD code before finalising' }); return; }
      data = { status: 'FINAL', finalizedAt: new Date(), finalizedById: r.a.userId };
    } else if (to === 'DISMISSED') {
      if (s === 'FINAL') { res.status(409).json({ error: 'Reopen the case study first' }); return; }
      data = { status: 'DISMISSED', dismissedAt: new Date(), dismissedById: r.a.userId, nextDueAt: null, closedAt: r.c.closedAt ?? new Date() };
    } else {
      if (s !== 'FINAL' && s !== 'DISMISSED') { res.status(409).json({ error: 'Case study is already open' }); return; }
      data = { status: 'READY', finalizedAt: null, finalizedById: null, dismissedAt: null, dismissedById: null };
    }
    await prisma.researchCase.update({ where: { id: r.c.id }, data: { ...data, updatedById: r.a.userId } });
    res.json({ ok: true });
  } catch (e) { fail(res, e, 'update case study status'); }
};
export const finalizeCase = transition('FINAL');
export const dismissCase = transition('DISMISSED');
export const reopenCase = transition('READY');

/** GET /visits?q= — any doctor's OPD visits (last 90 days) not in a case, to start one by hand. */
export const listUnlinkedVisits = async (req: Request, res: Response) => {
  try {
    const a = await getActor(req);
    if (!a?.isResearchDoctor) { res.status(403).json({ error: 'Case studies are enabled only for research doctors' }); return; }
    const since = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    const q = String(req.query.q ?? '').trim();
    // Hospital-wide list — require a search term.
    if (q.length < 2) { res.json([]); return; }
    const rows = await prisma.oPDAssessment.findMany({
      where: {
        createdAt: { gte: since },
        OR: [{ name: { contains: q } }, { uhId: { contains: q } }, { treatmentPlan: { contains: q } }, { consultant: { contains: q } }],
      },
      select: { id: true, name: true, uhId: true, age: true, gender: true, createdAt: true, treatmentPlan: true, consultant: true, department: true },
      orderBy: { createdAt: 'desc' },
      take: 60,
    });
    const linked = await prisma.researchCaseEncounter.findMany({
      where: { sourceType: 'OPD', sourceId: { in: rows.map((r) => String(r.id)) } },
      select: { sourceId: true },
    });
    const ls = new Set(linked.map((l) => l.sourceId));
    res.json(rows.filter((r) => !ls.has(String(r.id))).slice(0, 30).map((r) => ({
      id: r.id, name: r.name, uhId: r.uhId, age: r.age, gender: r.gender, date: r.createdAt, doctor: r.consultant, department: r.department,
      diagnosis: r.treatmentPlan?.startsWith('Diagnosis: ') ? r.treatmentPlan.split('\n')[0].slice(11) : '',
    })));
  } catch (e) { fail(res, e, 'list visits'); }
};

/** POST /cases { assessmentId } — start a case from a single visit. */
export const createCase = async (req: Request, res: Response) => {
  try {
    const a = await getActor(req);
    if (!a?.isResearchDoctor) { res.status(403).json({ error: 'Case studies are enabled only for research doctors' }); return; }
    const id = Number(req.body?.assessmentId);
    if (!Number.isInteger(id)) { res.status(400).json({ error: 'assessmentId required' }); return; }
    const caseId = await createManualCase(id);
    res.status(201).json({ id: caseId });
  } catch (e) { fail(res, e, 'create case study'); }
};

// ─── Admin: who is a research doctor / committee member ─────────────────────

/** GET /access — research doctors + committee members, plus all doctors for picking. */
export const getAccess = async (req: Request, res: Response) => {
  try {
    const a = await getActor(req);
    if (!a?.isAdmin) { res.status(403).json({ error: 'Admin access required' }); return; }
    const [doctors, committee] = await Promise.all([
      prisma.doctor.findMany({
        where: { isActive: { not: false } },
        select: { id: true, name: true, departmentName: true, isResearchDoctor: true, researchEnabledAt: true, userId: true },
        orderBy: { name: 'asc' },
      }),
      prisma.user.findMany({
        where: { OR: [{ isResearchCommittee: true }, { subAdminType: RESEARCH_COMMITTEE }] },
        select: { id: true, username: true, fullName: true, role: true, subAdminType: true, isResearchCommittee: true, isActive: true },
        orderBy: { username: 'asc' },
      }),
    ]);
    res.json({ doctors, committee });
  } catch (e) { fail(res, e, 'load research access'); }
};

/** GET /access/users?q= — users to add to the committee. */
export const searchUsers = async (req: Request, res: Response) => {
  try {
    const a = await getActor(req);
    if (!a?.isAdmin) { res.status(403).json({ error: 'Admin access required' }); return; }
    const q = String(req.query.q ?? '').trim();
    if (q.length < 2) { res.json([]); return; }
    const users = await prisma.user.findMany({
      where: { isActive: true, OR: [{ username: { contains: q } }, { fullName: { contains: q } }, { employeeId: { contains: q } }] },
      select: { id: true, username: true, fullName: true, role: true, subAdminType: true, isResearchCommittee: true },
      take: 20,
    });
    res.json(users);
  } catch (e) { fail(res, e, 'search users'); }
};

/** PUT /access/doctor/:id { enabled } */
export const setResearchDoctor = async (req: Request, res: Response) => {
  try {
    const a = await getActor(req);
    if (!a?.isAdmin) { res.status(403).json({ error: 'Admin access required' }); return; }
    const id = Number(req.params.id);
    const enabled = !!req.body?.enabled;
    const d = await prisma.doctor.findUnique({ where: { id }, select: { researchEnabledAt: true } });
    if (!d) { res.status(404).json({ error: 'Doctor not found' }); return; }
    await prisma.doctor.update({
      where: { id },
      data: { isResearchDoctor: enabled, ...(enabled && !d.researchEnabledAt ? { researchEnabledAt: new Date() } : {}), updatedBy: a.username },
    });
    res.json({ ok: true });
  } catch (e) { fail(res, e, 'update research doctor'); }
};

/** PUT /access/user/:id { enabled } */
export const setCommitteeMember = async (req: Request, res: Response) => {
  try {
    const a = await getActor(req);
    if (!a?.isAdmin) { res.status(403).json({ error: 'Admin access required' }); return; }
    const id = Number(req.params.id);
    await prisma.user.update({ where: { id }, data: { isResearchCommittee: !!req.body?.enabled, updatedBy: a.username } });
    res.json({ ok: true });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2025') { res.status(404).json({ error: 'User not found' }); return; }
    fail(res, e, 'update committee member');
  }
};
