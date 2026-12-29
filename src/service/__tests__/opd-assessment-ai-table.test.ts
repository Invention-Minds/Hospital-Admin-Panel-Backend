jest.mock('../../config/openai', () => ({ openai: {} }));

import { sanitizeTableValue, OpdFieldDef } from '../opd-assessment-ai';

const ear: OpdFieldDef = {
  key: 'earFindings', label: 'Ear', type: 'table',
  rows: ['External Auditory Canal (EAC)', 'Tympanic Membrane (TM)', 'Post Aural Area'],
  columns: ['R', 'L'],
};

describe('sanitizeTableValue', () => {
  it('keeps known row/column cells', () => {
    expect(sanitizeTableValue({
      'External Auditory Canal (EAC)': { R: ' Edematous ', L: 'Normal' },
      'Tympanic Membrane (TM)': { R: 'Perforated' },
    }, ear)).toEqual({
      'External Auditory Canal (EAC)': { R: 'Edematous', L: 'Normal' },
      'Tympanic Membrane (TM)': { R: 'Perforated' },
    });
  });

  it('drops unknown rows, columns and empty cells', () => {
    expect(sanitizeTableValue({
      'Nose': { R: 'x' },
      'Post Aural Area': { R: '', Middle: 'y', L: 'Normal' },
    }, ear)).toEqual({ 'Post Aural Area': { L: 'Normal' } });
  });

  it('rejects a plain sentence or empty result', () => {
    expect(sanitizeTableValue('Right TM perforated', ear)).toBeNull();
    expect(sanitizeTableValue(['a'], ear)).toBeNull();
    expect(sanitizeTableValue({}, ear)).toBeNull();
  });
});
