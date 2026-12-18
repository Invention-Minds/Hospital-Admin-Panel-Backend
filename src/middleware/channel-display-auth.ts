import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import prisma from '../service/prisma-client';
import { CHANNEL_DISPLAY_PURPOSE, channelDisplayNumber } from '../service/account-security.service';

export interface ChannelDisplaySession {
  userId: number;
  channel: number;
}

/**
 * Accepts ONLY a waiting-area TV's display token (login.controller issues it
 * to C<number> channel accounts), and only for that TV's own channel — the
 * `:channelId` route param must match the token. Staff tokens are refused
 * here, just as display tokens are refused by authenticateToken.
 *
 * Re-checked against the account on every request, like authenticateToken:
 * deactivating the account or resetting its password (iat before
 * passwordChangedAt) ends the TV's session at once, and an account whose
 * employee ID no longer names this channel is refused.
 *
 * 403 for every refusal: the web client treats it as "session over" and shows
 * the login page, which is what a TV should do.
 */
export const authenticateChannelDisplay = async (req: Request, res: Response, next: NextFunction) => {
  const token = req.headers['authorization']?.split(' ')[1];
  if (!token) {
    res.sendStatus(401);
    return;
  }

  let payload: any;
  try {
    payload = jwt.verify(token, process.env.JWT_SECRET as string, { algorithms: ['HS256'] });
  } catch {
    res.sendStatus(403);
    return;
  }
  const channel = payload?.channel;
  if (
    payload?.purpose !== CHANNEL_DISPLAY_PURPOSE ||
    typeof payload.id !== 'number' ||
    typeof channel !== 'number' ||
    String(channel) !== String(req.params.channelId)
  ) {
    res.sendStatus(403);
    return;
  }

  try {
    const u = await prisma.user.findUnique({
      where: { id: payload.id },
      select: { isActive: true, passwordChangedAt: true, role: true, employeeId: true },
    });
    if (!u || u.isActive === false || channelDisplayNumber(u) !== channel) {
      res.sendStatus(403);
      return;
    }
    if (u.passwordChangedAt && typeof payload.iat === 'number'
      && payload.iat < Math.floor(u.passwordChangedAt.getTime() / 1000)) {
      res.sendStatus(403);
      return;
    }
  } catch (e) {
    console.error('[channel-display] session check failed:', (e as Error).message);
    res.sendStatus(503);
    return;
  }

  (req as any).channelDisplay = { userId: payload.id, channel } satisfies ChannelDisplaySession;
  next();
};
