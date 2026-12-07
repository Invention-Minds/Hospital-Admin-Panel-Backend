import type { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';

/**
 * Shared-secret guard for inbound webhooks (e.g. HMIS posting lab results,
 * payment confirmations, discharges). JWT is the wrong tool here — the caller
 * is an external system, not a logged-in user.
 *
 * The caller must send `X-Webhook-Secret: <secret>` matching the configured
 * env value. Comparison is constant-time.
 *
 * FAILS CLOSED: if the env secret is not set, every request gets 503. (It used
 * to let requests through unauthenticated, which left payment / discharge /
 * lab-result webhooks open to anyone.) Set the secret on this server and on
 * the caller to enable the integration.
 */

export const timingSafeEqual = (a: string, b: string): boolean => {
  // Hash both sides so lengths always match and nothing leaks via timing.
  const ah = crypto.createHash('sha256').update(a).digest();
  const bh = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ah, bh);
};

export const verifyWebhookSecret = (envVar: string) => {
  let warned = false;
  return (req: Request, res: Response, next: NextFunction): void => {
    const expected = process.env[envVar];
    if (!expected) {
      if (!warned) {
        console.warn(`[webhook-secret] ${envVar} is not set — rejecting inbound webhooks (503) until it is.`);
        warned = true;
      }
      res.status(503).json({ error: 'Webhook not configured' });
      return;
    }
    const provided = req.headers['x-webhook-secret'];
    if (typeof provided === 'string' && timingSafeEqual(provided, expected)) {
      next();
      return;
    }
    res.status(401).json({ error: 'Invalid or missing webhook secret' });
  };
};
