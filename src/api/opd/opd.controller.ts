import { Request, Response } from 'express';
import prisma from '../../service/prisma-client';
import { convertOpdToIpd } from '../conversion/opd-to-ipd';
import { proposeFromOpd } from '../conversion/opd-refer-for-admission';
import { getClinicalActor } from '../../middleware/audit-guard';
import { auditLog } from '../../service/app-audit';
import { snapshotTemplateFields } from '../note-template/note-template.controller';
import { generateTemplatedOpdDraft, OpdFieldDef } from '../../service/opd-assessment-ai';
import { raiseByRule } from '../incident/rule-catalogue';
import { planForSave, withDiagnosis } from './opd-diagnosis';
import { followUpForSave, vaccinationsForSave } from './opd-followup-vaccination';

// Phase 9.21 — AI auto-fill of an OPD note template from the doctor's dictation.
// POST /api/opd/ai-draft  body: { noteTemplateId, dictation, header? }
export const aiDraftOpd = async (req: Request, res: Response): Promise<void> => {
  try {
    const { noteTemplateId, dictation, header } = req.body as {
      noteTemplateId?: string;
      dictation?: string;
      header?: { name?: string | null; age?: string | null; gender?: string | null; vitals?: string | null };
    };
    if (!noteTemplateId) { res.status(400).json({ error: 'noteTemplateId is required' }); return; }
    if (!dictation || !dictation.trim()) { res.status(400).json({ error: 'dictation is required' }); return; }

    const template = await prisma.noteTemplate.findUnique({ where: { id: noteTemplateId } });
    if (!template) { res.status(404).json({ error: 'Template not found' }); return; }

    let fields: OpdFieldDef[] = [];
    try { fields = JSON.parse(template.fields); } catch { fields = []; }
    if (!Array.isArray(fields) || fields.length === 0) {
      res.status(400).json({ error: 'Template has no fillable fields' });
      return;
    }

    const draft = await generateTemplatedOpdDraft(dictation, { name: template.name, fields }, header);

    await auditLog(req, {
      module: 'opd-assessment', action: 'UPDATE', entityType: 'NoteTemplate',
      entityId: template.id, payload: { aiDraft: true, model: draft.modelVersion },
    });

    res.status(200).json(draft);
  } catch (error) {
    console.error('[opd] aiDraftOpd failed:', error);
    res.status(500).json({ error: 'Failed to generate AI draft' });
  }
};

/**
 * "Any known drug allergy?" → columns. Absent in the body = leave alone (older
 * clients, the mobile app). "No" clears the details so a stale drug can't print.
 */
export function drugAllergyForSave(body: Record<string, any>): { knownDrugAllergy?: boolean | null; drugAllergyDetails?: string | null } {
  if (!Object.prototype.hasOwnProperty.call(body, 'knownDrugAllergy')) return {};
  const v = body.knownDrugAllergy;
  const known = v === true || v === 'yes' ? true : v === false || v === 'no' ? false : null;
  const details = typeof body.drugAllergyDetails === 'string' ? body.drugAllergyDetails.trim().slice(0, 2000) : '';
  return { knownDrugAllergy: known, drugAllergyDetails: known === true ? details || null : null };
}

/**
 * The OPD form's field names → OPDAssessment columns. Shared by create and
 * update: update used to pass the form body straight to Prisma, which rejects
 * form-only names (patientName, uhid, dietType, …), so every edit of a saved
 * note failed. Fields the body doesn't carry come back `undefined`, which
 * Prisma leaves untouched on update.
 */
export function mapOpdFormToColumns(body: Record<string, any>, existingPlan?: string | null) {
  return {
    name: body.patientName,
    age: body.age != null ? String(body.age) : undefined,
    gender: body.gender,
    uhId: body.uhid,
    date: body.date,
    consultant: body.consultant,
    department: body.department,
    assessmentTime: body.assessmentTime,
    height: body.height,
    weight: body.weight,

    hr: body.hr,
    rr: body.rr,
    pulse: body.pulse,
    bp: body.bp,
    temp: body.temp,
    spo2: body.spo2,

    oralDiet: body.dietType,
    enteralFeed: body.enteralFeed,
    npo: body.npo,
    allergies: body.allergies,
    ...drugAllergyForSave(body),
    painScore: body.painScore,
    screeningReq: body.otherScreening,
    implantCounsel: body.counsellingImplants,

    history: body.history,
    examination: body.examination,
    investigation: body.investigation,
    // The form's Diagnosis box has no column of its own — it is saved as the
    // first line of treatmentPlan, the same way the mobile app saves it.
    treatmentPlan: planForSave(body, existingPlan),

    doctorSealSign: body.doctorSign,
    doctorName: body.doctorName,
    kmcNo: body.kmcNo,
    staffName: body.staffName,
    staffEmpId: body.staffEmpId,

    followUp: followUpForSave(body.followUp),
    vaccinations: vaccinationsForSave(body.vaccinations),
  };
}

export const createOpdAssessment = async (req: Request, res: Response): Promise<void> => {
    try {
      const actorId = getClinicalActor(req, res);
      if (actorId === null) return;

      // Note-template snapshot path. When the doctor used a template, snapshot
      // its fields[] now (OPD has no separate "sign" step like discharge does
      // — save IS the lock). The `templatedValues` JSON column stores
      // `{_schema, _values}` so prints stay stable even if the live template
      // changes later.
      const noteTemplateId: string | undefined = req.body.noteTemplateId || undefined;
      const templatedValueMap: Record<string, unknown> | undefined = req.body.templatedValueMap;
      let templatedValues: string | undefined;
      if (noteTemplateId && templatedValueMap) {
        const fieldDefs = await snapshotTemplateFields(noteTemplateId);
        templatedValues = JSON.stringify({
          _schema: fieldDefs ?? [],
          _values: templatedValueMap,
        });
      }

      const data = {
        ...mapOpdFormToColumns(req.body),
        appointmentId: req.body.appointmentId ? Number(req.body.appointmentId) : null,
        createdBy: actorId, // OPDAssessment.createdBy is Int — store JWT id

        // Templated path columns
        noteTemplateId: noteTemplateId ?? null,
        templatedValues: templatedValues ?? null,
      };

      const opd = await prisma.oPDAssessment.create({ data });
      res.status(200).json(withDiagnosis(opd));

      // Phase 9.24 — auto-incident: OPD saved with no clinical narrative
      // (neither legacy hand-written sections nor a filled template).
      const hasHandwritten = Boolean(req.body.history || req.body.examination || req.body.treatmentPlan);
      const hasTemplate = Boolean(noteTemplateId && templatedValues);
      if (!hasHandwritten && !hasTemplate) {
        raiseByRule('OPD_ASSESSMENT_MISSING_REQUIRED_FIELD', {
          patientName: req.body.patientName ?? null,
          appointmentId: req.body.appointmentId ? Number(req.body.appointmentId) : null,
          department: req.body.department ?? null,
          extras: { uhid: req.body.uhId, opdAssessmentId: opd.id },
        }).catch(() => { /* hooks are best-effort */ });
      }
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Error creating OPD assessment' });
    }
  };
  
  

/**
 * GET /api/opd/follow-ups?appointmentIds=1,2,3 → [{ appointmentId, followUp }]
 * The follow-up chosen on each appointment's OPD note, for the Today's list
 * label. Only notes that have one are returned; at most 500 ids.
 */
export const getOpdFollowUps = async (req: Request, res: Response): Promise<void> => {
  try {
    const ids = String(req.query.appointmentIds ?? '')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0)
      .slice(0, 500);
    if (!ids.length) { res.status(200).json([]); return; }
    const rows = await prisma.oPDAssessment.findMany({
      where: { appointmentId: { in: ids }, followUp: { not: null } },
      select: { appointmentId: true, followUp: true },
      orderBy: { id: 'asc' }, // latest note per appointment wins below
    });
    const byAppt = new Map<number, string>();
    for (const r of rows) if (r.appointmentId != null && r.followUp) byAppt.set(r.appointmentId, r.followUp);
    res.status(200).json([...byAppt].map(([appointmentId, followUp]) => ({ appointmentId, followUp })));
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Error fetching follow-ups' });
  }
};

export const getOpdAssessmentById = async (req: Request, res: Response): Promise<void> => {
  try {
    const opd = await prisma.oPDAssessment.findFirst({
      where: { appointmentId: Number(req.params.appointmentId) }
    });
    res.status(200).json(opd ? withDiagnosis(opd) : opd);
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Error fetching OPD assessment' });
  }
};

export const updateOpdAssessment = async (req: Request, res: Response): Promise<void> => {
  try {
    const actorId = getClinicalActor(req, res);
    if (actorId === null) return;

    // Re-snapshot the template at every update so any new field defs the
    // admin published while the doctor was editing get baked in. (For OPD,
    // every save is a "lock" — no separate sign step.)
    const noteTemplateId: string | undefined = req.body.noteTemplateId || undefined;
    const templatedValueMap: Record<string, unknown> | undefined = req.body.templatedValueMap;

    // Same mapping as create. id, appointmentId, createdBy and timestamps are
    // never taken from the body, so an edit can't move or re-attribute a note.
    // When only one of diagnosis / treatment plan is sent, the other is kept
    // from the saved row (they share the treatmentPlan column).
    const partialPlan = (req.body?.diagnosis === undefined) !== (req.body?.treatmentPlan === undefined);
    const existing = partialPlan
      ? await prisma.oPDAssessment.findUnique({ where: { id: Number(req.params.id) }, select: { treatmentPlan: true } })
      : null;
    const data: Record<string, unknown> = mapOpdFormToColumns(req.body, existing?.treatmentPlan);

    if (noteTemplateId && templatedValueMap) {
      const fieldDefs = await snapshotTemplateFields(noteTemplateId);
      data['noteTemplateId'] = noteTemplateId;
      data['templatedValues'] = JSON.stringify({
        _schema: fieldDefs ?? [],
        _values: templatedValueMap,
      });
    }

    const updated = await prisma.oPDAssessment.update({
      where: { id: Number(req.params.id) },
      data,
    });
    res.status(200).json(withDiagnosis(updated));
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Error updating OPD assessment' });
  }
};

export const deleteOpdAssessment = async (req: Request, res: Response): Promise<void> => {
  try {
    await prisma.oPDAssessment.delete({
      where: { id: Number(req.params.id) }
    });
    res.status(200).json({ message: 'OPD assessment deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Error deleting OPD assessment' });
  }
};
export const getOpdByAppointmentId = async (req: Request, res: Response): Promise<void> => {
    try {
      const opd = await prisma.oPDAssessment.findFirst({
        where: { appointmentId: Number(req.params.appointmentId) }
      });

      if (!opd) {
        res.status(200).json(null); // Return null if no record exists
        return;
      }

      res.status(200).json(withDiagnosis(opd));
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Error fetching OPD assessment' });
    }
  };

/**
 * Admit OPD patient to IPD
 * Converts OPD appointment to IPD admission, carries forward prescriptions and investigations
 */
/**
 * Phase 3 (WF-2) — Refer this OPD patient for admission.
 *
 * Creates a PROPOSED IpdAdmission + a REQUESTED IpdBedRequest. The bed-request
 * lands in the NS acceptance queue; nothing flips to 'admitted' until the full
 * handshake completes (NS accept → bedside attender accept).
 */
export const referForAdmission = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      appointmentId,
      diagnosis,
      urgency,
      preferredBedType,
      preferredWardId,
      admittingDoctorId,
      admittingDoctorName,
      admissionType,
    } = req.body as {
      appointmentId: number | string;
      diagnosis: string;
      urgency?: 'routine' | 'urgent' | 'emergency';
      preferredBedType?: string;
      preferredWardId?: string;
      admittingDoctorId?: number | null;
      admittingDoctorName: string;
      admissionType?: string;
    };

    const apptId = typeof appointmentId === 'string' ? parseInt(appointmentId, 10) : appointmentId;
    if (!apptId || Number.isNaN(apptId)) {
      res.status(400).json({ error: 'appointmentId is required' });
      return;
    }
    if (!diagnosis || diagnosis.trim().length < 3) {
      res.status(400).json({ error: 'diagnosis (min 3 chars) is required' });
      return;
    }
    if (!admittingDoctorName || admittingDoctorName.trim().length < 2) {
      res.status(400).json({ error: 'admittingDoctorName is required' });
      return;
    }

    const result = await proposeFromOpd({
      appointmentId: apptId,
      diagnosis: diagnosis.trim(),
      urgency: urgency || 'routine',
      preferredBedType,
      preferredWardId,
      admittingDoctorId: admittingDoctorId ?? null,
      admittingDoctorName: admittingDoctorName.trim(),
      admissionType,
      actorUsername: req.user?.username ?? null,
      actorId: typeof req.user?.id === 'number' ? req.user.id : null,
    });

    await auditLog(req, {
      module: 'opd',
      action: 'CREATE',
      entityType: 'IpdAdmission',
      entityId: result.admission.id,
      payload: {
        admissionNo: result.admission.admissionNo,
        bedRequestId: result.bedRequest.id,
        urgency: result.bedRequest.urgency,
        appointmentId: apptId,
      },
      notes: 'OPD refer-for-admission (WF-2 handshake started)',
    });

    res.status(201).json({
      message: 'Bed request raised. Nursing station will accept and notify.',
      data: result,
    });
  } catch (error) {
    console.error('Error referring OPD patient for admission:', error);
    res.status(500).json({
      error: error instanceof Error ? error.message : 'Failed to refer for admission',
    });
  }
};

export const admitToIpd = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      appointmentId,
      wardId,
      bedId,
      admittingDoctorId,
      admittingDoctorName,
      admissionType = 'routine',
    } = req.body;

    // Validate required fields
    if (!appointmentId || !wardId || !bedId || !admittingDoctorName) {
      res.status(400).json({
        message:
          'Missing required fields: appointmentId, wardId, bedId, admittingDoctorName',
      });
      return;
    }

    // Convert OPD to IPD
    const result = await convertOpdToIpd(
      appointmentId,
      wardId,
      bedId,
      admittingDoctorId || 0,
      admittingDoctorName,
      admissionType
    );

    res.status(201).json({
      message: 'Patient admitted to IPD from OPD',
      data: result,
    });
  } catch (error) {
    console.error('Error admitting OPD patient to IPD:', error);
    res.status(500).json({
      message: 'Error admitting patient to IPD',
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
};