import type { Request, Response } from 'express';
import prisma from '../../service/prisma-client';

// ER board for the mobile app: cases still in the ER (arrived / stabilized),
// red triage first, then longest waiting. Each row carries how many medicines
// nurses entered for a doctor that are still waiting for approval.

const OPEN = ['arrived', 'stabilized'];
const TRIAGE_RANK: Record<string, number> = { red: 0, yellow: 1, green: 2, black: 3 };

export type ErBoardRow = {
  id: number;
  prn: string;
  patientPrn: string | null;
  patientName: string;
  age: number | null;
  gender: string | null;
  triage: string;
  complaint: string;
  status: string;
  arrivedAt: string;
  waitingMinutes: number;
  pendingMedicines: number;
};

export function sortBoard<T extends { triage: string; arrivedAt: string }>(rows: T[]): T[] {
  return [...rows].sort(
    (a, b) =>
      (TRIAGE_RANK[a.triage.toLowerCase()] ?? 9) - (TRIAGE_RANK[b.triage.toLowerCase()] ?? 9) ||
      new Date(a.arrivedAt).getTime() - new Date(b.arrivedAt).getTime(),
  );
}

/** GET /api/emergency/mobile/board */
export const getErBoard = async (_req: Request, res: Response): Promise<void> => {
  try {
    const cases = await prisma.emergency.findMany({
      where: { status: { in: OPEN } },
      select: { id: true, prn: true, patientPrn: true, patientName: true, age: true, gender: true, triageCategory: true, presentingComplaint: true, status: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });
    // The approval counts are extra: the board still loads without them
    // (e.g. before the NurseMedOrder migration is applied).
    const pending = cases.length
      ? await prisma.nurseMedOrder
          .groupBy({ by: ['emergencyId'], where: { emergencyId: { in: cases.map((c) => c.id) }, status: 'pending' }, _count: { _all: true } })
          .catch((err: Error) => {
            console.warn('[emergency:mobile-board] pending medicines unavailable:', err.message);
            return [] as { emergencyId: number | null; _count: { _all: number } }[];
          })
      : [];
    const pendingBy = new Map(pending.map((p) => [p.emergencyId, p._count._all]));
    const now = Date.now();
    const rows: ErBoardRow[] = cases.map((c) => ({
      id: c.id,
      prn: c.prn,
      patientPrn: c.patientPrn,
      patientName: c.patientName,
      age: c.age,
      gender: c.gender,
      triage: c.triageCategory,
      complaint: c.presentingComplaint,
      status: c.status,
      arrivedAt: c.createdAt.toISOString(),
      waitingMinutes: Math.max(0, Math.round((now - c.createdAt.getTime()) / 60000)),
      pendingMedicines: pendingBy.get(c.id) ?? 0,
    }));
    res.set('Cache-Control', 'private, no-store').json({ data: sortBoard(rows) });
  } catch (err) {
    console.error('[emergency:mobile-board] failed:', err);
    res.status(500).json({ error: 'Could not load the ER board' });
  }
};
