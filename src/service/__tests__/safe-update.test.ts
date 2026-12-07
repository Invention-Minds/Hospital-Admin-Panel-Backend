import { pickUpdatable } from '../safe-update';

describe('pickUpdatable (mass-assignment guard)', () => {
  it('drops relation keys (nested writes), unknown keys, id and audit fields', () => {
    const out = pickUpdatable('IpdAdmission', {
      id: 'x',
      createdAt: '2020-01-01',
      updatedBy: 'attacker',
      prescriptions: { deleteMany: {} }, // relation → nested write
      discharge: { create: {} },
      notARealColumn: 1,
      status: 'admitted',
    });
    expect(out).toEqual({ status: 'admitted' });
  });

  it('honours per-handler deny lists and works with accessor-style names', () => {
    const out = pickUpdatable('mlcCase', { mlcNo: 'MLC-1', emergencyId: 9, injuries_detail: { set: [] } }, ['mlcNo', 'emergencyId']);
    expect(out).toEqual({});
  });

  it('keeps ordinary columns (incl. foreign-key scalars and nulls)', () => {
    const out = pickUpdatable<Record<string, unknown>>('Emergency', { prn: 1, chiefComplaint: 'pain', triageCategory: null }, ['prn']);
    expect(out).not.toHaveProperty('prn');
    expect(Object.keys(out).every((k) => ['chiefComplaint', 'triageCategory'].includes(k))).toBe(true);
  });

  it('returns {} for non-object bodies and throws for an unknown model', () => {
    expect(pickUpdatable('Appointment', null)).toEqual({});
    expect(pickUpdatable('Appointment', [1, 2])).toEqual({});
    expect(() => pickUpdatable('NoSuchModel', {})).toThrow(/unknown Prisma model/);
  });
});
