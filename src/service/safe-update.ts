import { Prisma } from '@prisma/client';

/**
 * Mass-assignment guard for handlers that pass a request body to Prisma.
 *
 * `prisma.x.update({ data: { ...req.body } })` lets a caller set ANY column and,
 * through Prisma nested writes, change or delete RELATED rows — e.g.
 * `{ "prescriptions": { "deleteMany": {} } }` on an IPD admission. This keeps
 * only keys that are plain (scalar / enum) columns of the model, minus:
 *   • id, createdAt/updatedAt and the audit columns (stamped by the server)
 *   • anything the handler lists in `deny` (server-owned fields)
 * Relation keys and unknown keys are dropped silently (the UI often PUTs a
 * whole object back, including relations it loaded).
 *
 * Field lists come from Prisma's own schema metadata, so they follow the
 * schema automatically — no hand-kept allowlists to go stale.
 */

const ALWAYS_DENY = new Set([
  'id', 'createdAt', 'updatedAt', 'createdBy', 'createdById', 'updatedBy', 'updatedById',
]);

const cache = new Map<string, Set<string>>();

type DmmfModel = { name: string; fields: { name: string; kind: string }[] };

/** Schema metadata from the generated client (what @prisma/client re-exports). */
function models(): DmmfModel[] | null {
  const fromClient = (Prisma as unknown as { dmmf?: { datamodel: { models: DmmfModel[] } } } | undefined)?.dmmf;
  if (fromClient) return fromClient.datamodel.models;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const gen = require('.prisma/client');
    return gen?.Prisma?.dmmf?.datamodel?.models ?? null;
  } catch {
    return null;
  }
}

/** Scalar column names of the model, or null when metadata isn't available. */
function scalarFields(model: string): Set<string> | null {
  const key = model.toLowerCase();
  const hit = cache.get(key);
  if (hit) return hit;
  const all = models();
  if (!all) return null;
  const m = all.find((x) => x.name.toLowerCase() === key);
  if (!m) throw new Error(`[safe-update] unknown Prisma model "${model}"`);
  const set = new Set(m.fields.filter((f) => f.kind === 'scalar' || f.kind === 'enum').map((f) => f.name));
  cache.set(key, set);
  return set;
}

/** Without metadata: still refuse anything shaped like a Prisma nested write. */
const NESTED_OPS = /^(create|createMany|connect|connectOrCreate|set|disconnect|delete|deleteMany|update|updateMany|upsert)$/;
const looksNested = (v: unknown): boolean =>
  !!v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v) &&
  Object.keys(v as object).some((k) => NESTED_OPS.test(k));

/**
 * The subset of `body` that may be written to `model` (model name or its
 * prisma accessor, case-insensitive: 'IpdAdmission' / 'ipdAdmission').
 */
export function pickUpdatable<T = Record<string, unknown>>(
  model: string,
  body: unknown,
  deny: readonly string[] = [],
): T {
  const out: Record<string, unknown> = {};
  if (!body || typeof body !== 'object' || Array.isArray(body)) return out as T;
  const allowed = scalarFields(model);
  const extra = new Set(deny);
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (ALWAYS_DENY.has(k) || extra.has(k)) continue;
    if (allowed ? !allowed.has(k) : looksNested(v)) continue;
    if (v === undefined) continue;
    out[k] = v;
  }
  return out as T;
}
