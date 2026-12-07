import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';

/**
 * Lightweight in-memory rate limiter (no external dependency).
 *
 * Two modes:
 *   - mode: 'failures' (default) — counts FAILED responses (any 4xx/5xx). Only
 *     a 2xx clears the account counters. Use for login / OTP / MFA verify.
 *     Failures are tracked under two keys so neither rotating IPs nor rotating
 *     accounts gets around the limit:
 *       • `ip|account` — the usual case
 *       • `acct:account` — the same account from any IP (stops distributed
 *         guessing of one password / one MFA code)
 *     (Before: only 401/403 counted and ANY other response — e.g. a 400 or a
 *     500 from a malformed body — wiped the counter, so the limit could be
 *     reset at will.)
 *   - mode: 'all' — counts every request. Use for abuse-prone endpoints like
 *     OTP/SMS send to stop flooding.
 *
 * The client IP is `req.ip` (trust proxy = 1 in index.ts → the address nginx
 * saw). It used to be the FIRST X-Forwarded-For entry, which the client
 * controls — a fresh fake IP per request bypassed every limit.
 *
 * State is per-process (resets on restart, not shared across instances) —
 * consistent with the other in-memory state in this codebase. For multi-
 * instance deployments move this to Redis.
 */

interface Entry {
  count: number;
  resetAt: number; // epoch ms
}

export interface RateLimitOptions {
  windowMs: number;
  /** Max allowed (failures, or total requests in 'all' mode) within the window. */
  max: number;
  mode?: 'failures' | 'all';
  /** Custom key. Defaults to client IP + account (see accountOf). */
  keyGenerator?: (req: Request) => string;
  /** Message returned on 429. */
  message?: string;
}

/** The real client IP (see header comment). Shared with the global limiter / security logger. */
export const clientIp = (req: Request): string => req.ip || req.socket?.remoteAddress || 'unknown';

/**
 * Which account a request is about: the identifier typed at sign-in, or the
 * user id inside a login-challenge token (MFA / email OTP / password steps),
 * so signing in again for a fresh challenge doesn't reset the count. The
 * token is only DECODED here to pick a key — it is verified by the handler.
 */
export const accountOf = (req: Request): string => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const typed = b.employeeId ?? b.phoneNumber ?? b.identifier ?? b.username ?? b.phone ?? b.mobile;
  if (typeof typed === 'string' || typeof typed === 'number') {
    const v = String(typed).trim().toLowerCase();
    if (v) return `id:${v.slice(0, 64)}`;
  }
  const tok = b.challengeToken ?? b.token;
  if (typeof tok === 'string' && tok.length < 4096) {
    const decoded = jwt.decode(tok);
    const uid = decoded && typeof decoded === 'object' ? (decoded as { id?: unknown }).id : undefined;
    if (typeof uid === 'number' || typeof uid === 'string') return `uid:${uid}`;
  }
  return '';
};

const defaultKey = (req: Request): string => `${clientIp(req)}|${accountOf(req)}`;

export const rateLimit = (opts: RateLimitOptions) => {
  const mode = opts.mode ?? 'failures';
  const keyOf = opts.keyGenerator ?? defaultKey;
  const message = opts.message ?? 'Too many attempts. Please try again later.';
  const store = new Map<string, Entry>();

  // Periodic sweep so the map can't grow unbounded.
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, e] of store) if (now >= e.resetAt) store.delete(k);
  }, opts.windowMs);
  // Don't keep the event loop alive solely for the sweep.
  if (typeof sweep.unref === 'function') sweep.unref();

  const live = (key: string, now: number): Entry | undefined => {
    const e = store.get(key);
    return e && now < e.resetAt ? e : undefined;
  };
  const bump = (key: string) => {
    const now = Date.now();
    const e = live(key, now);
    if (e) e.count += 1;
    else store.set(key, { count: 1, resetAt: now + opts.windowMs });
  };

  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    const key = keyOf(req);
    // Per-account key only with the default key generator and a known account.
    const acct = opts.keyGenerator ? '' : accountOf(req);
    const keys = acct ? [key, `acct:${acct}`] : [key];

    const over = keys.map((k) => live(k, now)).find((e) => e && e.count >= opts.max);
    if (over) {
      res.setHeader('Retry-After', String(Math.ceil((over.resetAt - now) / 1000)));
      res.status(429).json({ error: message });
      return;
    }

    if (mode === 'all') {
      bump(key);
      next();
      return;
    }

    // 'failures' mode — decide after the response is known.
    res.on('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        for (const k of keys) store.delete(k); // genuine success clears
        return;
      }
      if (res.statusCode >= 400) for (const k of keys) bump(k);
    });
    next();
  };
};
