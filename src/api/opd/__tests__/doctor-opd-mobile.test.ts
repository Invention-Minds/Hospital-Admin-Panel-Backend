jest.mock('../../../service/prisma-client', () => ({ __esModule: true, default: {} }));
jest.mock('../../appointments/appointment.controller', () => ({ notifyConsultationStarted: jest.fn() }));
jest.mock('../../../service/app-audit', () => ({ auditLog: jest.fn() }));
// whatsapp.controller schedules crons when loaded; the follow-up send only needs these two.
jest.mock('../../whatsapp/whatsapp.controller', () => ({ formatGoBuzzNumber: jest.fn(), sendGoBuzzMessage: jest.fn() }));

import { cleanTablets, joinPlan, splitPlan, visitState } from '../doctor-opd-mobile.controller';

describe('cleanTablets (sign + update)', () => {
  it('fills the missing name from the other and keeps the unit', () => {
    expect(cleanTablets([{ brandName: 'Dolo 650', frequency: '1-0-1', duration: '3 days', quantity: 5.6, quantityUnit: 'nos' }])).toEqual([
      { genericName: 'Dolo 650', brandName: 'Dolo 650', frequency: '1-0-1', duration: '3 days', instructions: '', quantity: 6, quantityUnit: 'nos' },
    ]);
  });

  it('drops blank lines and rejects a line without dose or duration', () => {
    expect(cleanTablets([{ brandName: '' }, { brandName: 'A', frequency: '1-0-0', duration: '5 days' }])).toHaveLength(1);
    expect(cleanTablets([{ brandName: 'A', frequency: '1-0-0' }])).toBeNull();
    expect(cleanTablets([])).toBeNull();
    expect(cleanTablets('nope')).toBeNull();
  });
});

describe('visitState', () => {
  it('maps the web booleans to one state', () => {
    expect(visitState({ checkedOut: false, endConsultation: null, postPond: null })).toBe('waiting');
    expect(visitState({ checkedOut: null, endConsultation: null, postPond: true })).toBe('postponed');
    expect(visitState({ checkedOut: true, endConsultation: null, postPond: null })).toBe('in_consultation');
    expect(visitState({ checkedOut: true, endConsultation: false, postPond: true })).toBe('in_consultation');
    expect(visitState({ checkedOut: true, endConsultation: true, postPond: null })).toBe('done');
  });
});

describe('diagnosis stored inside treatmentPlan', () => {
  it('round-trips diagnosis and plan', () => {
    const stored = joinPlan('Type 2 diabetes, uncontrolled', 'Metformin 500 BD\nReview in 2 weeks');
    expect(stored).toBe('Diagnosis: Type 2 diabetes, uncontrolled\n\nMetformin 500 BD\nReview in 2 weeks');
    expect(splitPlan(stored)).toEqual({ diagnosis: 'Type 2 diabetes, uncontrolled', treatmentPlan: 'Metformin 500 BD\nReview in 2 weeks' });
  });

  it('handles only one half', () => {
    expect(joinPlan('', 'Rest')).toBe('Rest');
    expect(joinPlan('Viral fever', '')).toBe('Diagnosis: Viral fever');
    expect(splitPlan('Diagnosis: Viral fever')).toEqual({ diagnosis: 'Viral fever', treatmentPlan: '' });
    expect(joinPlan('  ', '  ')).toBeNull();
  });

  it('leaves web-written plans untouched', () => {
    expect(splitPlan('Tab PCM 650 SOS')).toEqual({ diagnosis: '', treatmentPlan: 'Tab PCM 650 SOS' });
    expect(splitPlan(null)).toEqual({ diagnosis: '', treatmentPlan: '' });
  });
});
