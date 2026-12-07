import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import prisma from '../service/prisma-client';

/**
 * Is a (signature-verified) session token still allowed? The JWT alone can't
 * know, so we check the account:
 *   • the user still exists and is active — deactivating someone ends their
 *     sessions at once, not when the token expires;
 *   • the token was issued no earlier than the last password change — a
 *     password change ends sessions opened before it (compared in whole
 *     seconds, the resolution of `iat`).
 */
export async function sessionUserOk(payload: { id?: unknown; iat?: unknown } | null | undefined): Promise<boolean> {
  const id = payload?.id;
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) return false;
  const u = await prisma.user.findUnique({ where: { id }, select: { isActive: true, passwordChangedAt: true } });
  if (!u || u.isActive === false) return false;
  if (u.passwordChangedAt && typeof payload?.iat === 'number') {
    if (payload.iat < Math.floor(u.passwordChangedAt.getTime() / 1000)) return false;
  }
  return true;
}

export const authenticateToken = async (req: Request, res: Response, next: NextFunction) => {
    const token = req.headers['authorization']?.split(' ')[1]; // Extract token from Authorization header
    const maintenance = await prisma.maintenance.findFirst();
    if (maintenance?.isActive) {
       res.status(503).json({
        error: "System is under maintenance. Please try again later."
      });
      return
    }
    if (!token) {
        res.sendStatus(401); // Unauthorized if token is not present
        return; // Ensure we return to avoid further processing
    }

    let user: any;
    try {
        user = jwt.verify(token, process.env.JWT_SECRET as string, { algorithms: ['HS256'] });
    } catch {
        res.sendStatus(403); // Forbidden if token is invalid
        return;
    }
    // Purpose-scoped tokens (login challenge, download grant) share the
    // secret but are never valid as a session token.
    if (!user || user.purpose) {
        res.sendStatus(403);
        return;
    }
    // 403 (not 401) so the web/mobile clients treat it like an expired session
    // (web → login page, mobile → refresh, which also re-checks the account).
    try {
        if (!(await sessionUserOk(user))) {
            res.sendStatus(403);
            return;
        }
    } catch (e) {
        console.error('[auth] session check failed:', (e as Error).message);
        res.sendStatus(503);
        return;
    }
    req.user = user; // Attach user information to request
    next(); // Proceed to the next middleware or route handler
};
