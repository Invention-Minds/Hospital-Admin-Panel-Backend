import type { Request, Response } from 'express';
import prisma from '../../service/prisma-client';
import { validateHmisEvent } from './hmis-inbound.validator';

/**
 * HMIS inbound events — OPD Phase 1.
 *
 * POST /api/hmis-sync/v1/events  (X-Webhook-Secret: HMIS_INBOUND_SECRET)
 *   200 ACCEPTED   stored
 *   200 STALE      stored, but a newer sequenceNo for the same record is already here
 *   200 DUPLICATE  this eventId was already accepted — nothing stored again
 *   400 REJECTED   stored for diagnosis; fix and re-send with the same eventId
 *
 * Stage 1 (UAT) only stores and validates. Mapping events into patients /
 * visits / bills / lab results is the next step, and will move rows to
 * PROCESSED.
 *
 * GET  /api/hmis-sync/inbound-events, /inbound-events/:id  (JWT) — staff view.
 */

const isP2002 = (e: unknown): boolean => (e as { code?: string })?.code === 'P2002';

export const receiveHmisEvent = async (req: Request, res: Response): Promise<void> => {
  const body: unknown = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    res.status(400).json({ status: 'REJECTED', errors: ['Request body must be one JSON object (one event per request)'] });
    return;
  }

  try {
    const { errors, warnings, meta } = validateHmisEvent(body as Record<string, unknown>);

    // Duplicate check — only an accepted (or later) event blocks a re-send.
    // A REJECTED row is overwritten so the HMIS can fix and re-send the same eventId.
    const existing = meta.eventId
      ? await prisma.hmisInboundEvent.findUnique({ where: { eventId: meta.eventId }, select: { id: true, status: true } })
      : null;

    if (existing && existing.status !== 'REJECTED') {
      await prisma.hmisInboundEvent.update({
        where: { id: existing.id },
        data: { duplicateCount: { increment: 1 }, lastDuplicateAt: new Date() },
      });
      res.status(200).json({ status: 'DUPLICATE', eventId: meta.eventId, id: existing.id });
      return;
    }

    let status = errors.length ? 'REJECTED' : 'ACCEPTED';
    if (status === 'ACCEPTED' && meta.recordType && meta.recordKey && meta.sequenceNo !== null) {
      const newer = await prisma.hmisInboundEvent.findFirst({
        where: {
          recordType: meta.recordType,
          recordKey: meta.recordKey,
          status: { in: ['ACCEPTED', 'PROCESSED'] },
          sequenceNo: { gt: meta.sequenceNo },
        },
        select: { id: true },
      });
      if (newer) status = 'STALE';
    }

    const data = {
      eventId: meta.eventId,
      eventType: meta.eventType,
      eventTime: meta.eventTime,
      sequenceNo: meta.sequenceNo,
      recordType: meta.recordType,
      recordKey: meta.recordKey,
      prn: meta.prn,
      visitNo: meta.visitNo,
      status,
      errors: errors.length ? JSON.stringify(errors) : null,
      warnings: warnings.length ? JSON.stringify(warnings) : null,
      payload: JSON.stringify(body),
    };

    let id: number;
    try {
      const row = existing
        ? await prisma.hmisInboundEvent.update({ where: { id: existing.id }, data, select: { id: true } })
        : await prisma.hmisInboundEvent.create({ data, select: { id: true } });
      id = row.id;
    } catch (e) {
      // Two deliveries of the same eventId raced; the other one won.
      if (isP2002(e)) {
        res.status(200).json({ status: 'DUPLICATE', eventId: meta.eventId });
        return;
      }
      throw e;
    }

    if (status === 'REJECTED') {
      res.status(400).json({ status, eventId: meta.eventId, id, errors, warnings });
      return;
    }
    res.status(200).json({
      status,
      eventId: meta.eventId,
      id,
      warnings,
      ...(status === 'STALE' && {
        message: 'A change with a higher sequenceNo for this record was already received; this one is kept but not applied.',
      }),
    });
  } catch (error) {
    console.error('[hmis-inbound] receiveHmisEvent failed:', error);
    res.status(500).json({ status: 'ERROR', error: 'Could not store the event — please retry' });
  }
};

const serialise = <T extends { sequenceNo: bigint | null }>(row: T) => ({
  ...row,
  sequenceNo: row.sequenceNo === null ? null : row.sequenceNo.toString(),
});

/** GET /api/hmis-sync/inbound-events?status=&eventType=&prn=&visitNo=&limit= */
export const listInboundEvents = async (req: Request, res: Response): Promise<void> => {
  try {
    const { status, eventType, prn, visitNo } = req.query as Record<string, string | undefined>;
    const limit = Math.min(Math.max(parseInt((req.query.limit as string) ?? '100', 10) || 100, 1), 500);
    const rows = await prisma.hmisInboundEvent.findMany({
      where: {
        ...(status && { status }),
        ...(eventType && { eventType }),
        ...(prn && { prn }),
        ...(visitNo && { visitNo }),
      },
      orderBy: { receivedAt: 'desc' },
      take: limit,
      select: {
        id: true, eventId: true, eventType: true, eventTime: true, sequenceNo: true,
        recordType: true, recordKey: true, prn: true, visitNo: true,
        status: true, errors: true, warnings: true,
        duplicateCount: true, lastDuplicateAt: true, receivedAt: true, updatedAt: true,
      },
    });
    res.status(200).json(rows.map(serialise));
  } catch (error) {
    console.error('[hmis-inbound] listInboundEvents failed:', error);
    res.status(500).json({ error: 'Failed to list inbound events' });
  }
};

/** GET /api/hmis-sync/inbound-events/:id */
export const getInboundEvent = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) {
      res.status(400).json({ error: 'Invalid id' });
      return;
    }
    const row = await prisma.hmisInboundEvent.findUnique({ where: { id } });
    if (!row) {
      res.status(404).json({ error: 'Inbound event not found' });
      return;
    }
    res.status(200).json(serialise(row));
  } catch (error) {
    console.error('[hmis-inbound] getInboundEvent failed:', error);
    res.status(500).json({ error: 'Failed to load inbound event' });
  }
};
