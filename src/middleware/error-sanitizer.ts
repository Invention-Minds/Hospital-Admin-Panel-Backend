import type { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';

/**
 * Stop internal error details from reaching clients.
 *
 * Many handlers answer `res.status(500).json({ error })` or
 * `{ message: error.message }`. Raw Prisma / Node errors expose model and
 * column names, constraint metadata, query arguments (sometimes patient data)
 * and stack traces. Rather than touching ~200 call sites, `sanitizeErrorResponses`
 * wraps `res.json` once:
 *   • any status: error OBJECTS (and stack / Prisma meta fields) are removed;
 *   • 5xx: a short plain-language message is kept (some handlers send business
 *     messages with 500), anything that looks internal is replaced with
 *     "Internal server error" + a reference id that is logged with the detail.
 * `finalErrorHandler` is the last middleware: thrown/next(err) errors, bad JSON
 * and oversized bodies get a clean JSON answer instead of Express's HTML page.
 */

const INTERNAL_HINT =
  /prisma|invocation|\binvalid `|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|stack|\bat \S+ \(|SQL|syntax|column|relation|constraint|foreign key|unique|TypeError|ReferenceError|RangeError|Cannot read|undefined|is not a function|Unexpected token|ENOENT|EACCES|timed out|socket|axios|status code \d{3}/i;

const DROP_KEYS = ['stack', 'meta', 'clientVersion', 'cause', 'errors', 'config', 'request', 'response'];
const TEXT_KEYS = ['error', 'message', 'details', 'detail', 'reason'];

const looksInternal = (s: string) => s.length > 200 || /[\n`]/.test(s) || INTERNAL_HINT.test(s);

const ref = () => crypto.randomBytes(4).toString('hex');

function scrub(body: Record<string, unknown>, status: number, req: Request): Record<string, unknown> {
  const out: Record<string, unknown> = { ...body };
  let leaked: unknown[] = [];
  for (const k of DROP_KEYS) {
    if (k in out) { leaked.push(out[k]); delete out[k]; }
  }
  for (const k of TEXT_KEYS) {
    const v = out[k];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string') {
      // An Error / Prisma error object serialised into the response.
      leaked.push(v);
      if (status >= 500 || k !== 'error') delete out[k];
      else out[k] = 'Request failed';
      continue;
    }
    if (status >= 500 && looksInternal(v)) {
      leaked.push(v);
      delete out[k];
    }
  }
  if (status >= 500 && leaked.length) {
    const id = ref();
    console.error(`[error-sanitizer] ${req.method} ${req.originalUrl} → ${status} ref=${id}`, ...leaked.map(trim));
    if (!out.error && !out.message) out.error = 'Internal server error';
    out.ref = id;
  }
  return out;
}

function trim(v: unknown): unknown {
  if (v instanceof Error) return `${v.name}: ${v.message}`.slice(0, 2000);
  try { return JSON.stringify(v).slice(0, 2000); } catch { return String(v).slice(0, 2000); }
}

export const sanitizeErrorResponses = (req: Request, res: Response, next: NextFunction): void => {
  const json = res.json.bind(res);
  res.json = ((body?: unknown) => {
    const status = res.statusCode;
    if (status >= 400 && body && typeof body === 'object' && !Array.isArray(body)) {
      return json(scrub(body as Record<string, unknown>, status, req));
    }
    return json(body);
  }) as Response['json'];
  next();
};

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export const finalErrorHandler = (err: any, req: Request, res: Response, _next: NextFunction): void => {
  if (res.headersSent) return;
  // body-parser / multer errors are the client's fault — say so without detail.
  if (err?.type === 'entity.too.large' || err?.code === 'LIMIT_FILE_SIZE') {
    res.status(413).json({ error: 'Request too large' });
    return;
  }
  if (err?.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'Invalid JSON body' });
    return;
  }
  if (err?.name === 'MulterError') {
    res.status(400).json({ error: 'Invalid file upload' });
    return;
  }
  const id = ref();
  console.error(`[error] ${req.method} ${req.originalUrl} ref=${id}`, err);
  res.status(500).json({ error: 'Internal server error', ref: id });
};
