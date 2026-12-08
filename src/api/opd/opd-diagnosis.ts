/**
 * OPDAssessment has no diagnosis column; the diagnosis is stored as the first
 * line of treatmentPlan ("Diagnosis: …"). Shared by the mobile API, the web OPD
 * form API and the visit-summary PDF so all three read and write it the same way.
 * (Kept dependency-free so the PDF builder can import it without a cycle.)
 */
export const DX_PREFIX = 'Diagnosis: ';

export function joinPlan(diagnosis: string | null | undefined, plan: string | null | undefined): string | null {
  const dx = diagnosis?.trim();
  const rest = plan?.trim() ?? '';
  if (!dx) return rest || null;
  return rest ? `${DX_PREFIX}${dx}\n\n${rest}` : `${DX_PREFIX}${dx}`;
}

export function splitPlan(stored: string | null | undefined): { diagnosis: string; treatmentPlan: string } {
  const text = stored ?? '';
  if (!text.startsWith(DX_PREFIX)) return { diagnosis: '', treatmentPlan: text };
  const nl = text.indexOf('\n');
  const first = nl === -1 ? text : text.slice(0, nl);
  return { diagnosis: first.slice(DX_PREFIX.length).trim(), treatmentPlan: nl === -1 ? '' : text.slice(nl).trim() };
}

/**
 * The stored treatmentPlan for a web form save. `existing` is the row's current
 * treatmentPlan, used when the body carries only one of diagnosis / plan so a
 * partial update never wipes the other. Returns undefined when the body carries
 * neither (Prisma then leaves the column alone).
 *
 * A drawn plan (data:image) is stored unchanged — a text prefix would break the image.
 */
export function planForSave(
  body: { diagnosis?: unknown; treatmentPlan?: unknown },
  existing?: string | null,
): string | null | undefined {
  const hasDx = body.diagnosis !== undefined;
  const hasPlan = body.treatmentPlan !== undefined;
  if (!hasDx && !hasPlan) return undefined;

  const prev = splitPlan(existing);
  // A client that still sends the combined text: take its diagnosis line apart.
  const sentPlan = hasPlan ? splitPlan(typeof body.treatmentPlan === 'string' ? body.treatmentPlan : '') : null;
  const plan = sentPlan ? sentPlan.treatmentPlan : prev.treatmentPlan;
  if (plan.startsWith('data:')) return plan;

  const dxSent = hasDx && typeof body.diagnosis === 'string' ? body.diagnosis : hasDx ? '' : undefined;
  const dx = dxSent !== undefined && dxSent.trim() ? dxSent : sentPlan?.diagnosis || (dxSent === undefined ? prev.diagnosis : '');
  return joinPlan(dx, plan);
}

/** A row as the web form expects it: diagnosis split out of treatmentPlan. */
export function withDiagnosis<T extends { treatmentPlan?: string | null }>(row: T): T & { diagnosis: string } {
  const { diagnosis, treatmentPlan } = splitPlan(row.treatmentPlan);
  return { ...row, diagnosis, treatmentPlan: row.treatmentPlan == null ? row.treatmentPlan as any : treatmentPlan };
}
